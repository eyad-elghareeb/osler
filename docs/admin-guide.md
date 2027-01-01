# Osler Admin Guide

This guide is the operator's manual for the Osler admin panel — the secure, role-gated back office that lets you manage users, content, the editorial review queue, and the audit trail. It covers the authentication flow, the pages it walks through in detail (dashboard, users, content, review queue, audit log), the content lifecycle, common admin workflows, and the troubleshooting steps you'll need when something goes wrong. The panel has seventeen nav pages; §5 lists every one of them with what it does, and §17 walks through the twelve that §6–§10 do not cover.

The admin panel is reachable at `/admin` on any Osler deployment that has the Cloudflare backend enabled. It is intentionally hidden from the public site: there is no link in the main app's navigation, and `robots` is set to `noindex, nofollow`. You either know the URL, or you don't.

> **Related guides:** [`hosting.md`](./hosting.md) · [`security.md`](./security.md) · [`cloudflare-backend.md`](./cloudflare-backend.md) · [`environment.md`](./environment.md)
>
> **Audience:** Osler instance operators — school administrators, content editors, and anyone with the `admin` or `content_admin` role on a deployed instance.

---

## Table of Contents

1. [Architecture at a glance](#1-architecture-at-a-glance)
2. [Roles and capabilities](#2-roles-and-capabilities)
3. [Authentication flow](#3-authentication-flow)
4. [Booting your first admin](#4-booting-your-first-admin)
5. [The admin shell](#5-the-admin-shell)
6. [Dashboard](#6-dashboard)
7. [Users](#7-users)
8. [Content](#8-content)
9. [Review Queue](#9-review-queue)
10. [Audit Log](#10-audit-log)
11. [The content lifecycle](#11-the-content-lifecycle)
12. [Common admin workflows](#12-common-admin-workflows)
13. [Audit log reference](#13-audit-log-reference)
14. [D1 SQL cheatsheet for operators](#14-d1-sql-cheatsheet-for-operators)
15. [Troubleshooting](#15-troubleshooting)
16. [Best practices](#16-best-practices)
17. [The other twelve pages](#17-the-other-twelve-pages)

---

## 1. Architecture at a glance

The admin panel is a Next.js client-side app under `/admin/*`. It talks exclusively to the Osler Cloudflare Worker backend at `/v1/admin/*`. No admin operation ever touches the user's local IndexedDB; everything is server-side and authoritative.

```
┌─────────────────────────────────────────────────────────────────────┐
│                         Browser (you)                                │
│                                                                      │
│   /admin/*  ── AdminShell ──┐                                        │
│                             │                                        │
│   sessionStorage:         │  Bearer <session-token>               │
│   { token, exp, ... }     │                                        │
│   localStorage: refresh token (30-day idle expiry)                 │
│                             ▼                                        │
└─────────────────────────────┬────────────────────────────────────────┘
                              │  HTTPS + JSON
                              ▼
┌─────────────────────────────────────────────────────────────────────┐
│                  Cloudflare Worker backend                           │
│                                                                      │
│   /v1/admin/me             ── identity + capabilities                │
│   /v1/admin/stats          ── dashboard counters                     │
│   /v1/admin/users*         ── user CRUD + sessions                   │
│   /v1/admin/content*       ── content CRUD + workflow                │
│   /v1/admin/content/pending ── review queue                          │
│   /v1/admin/content/:id/diff ── pending-vs-published diff            │
│   /v1/admin/audit          ── audit log paging + filter              │
│                                                                      │
│   Reads / writes:                                                    │
│     • D1 (users, sessions, content_objects, admin_audit)             │
│     • R2 (CONTENT binding — content bodies as JSON)                  │
└─────────────────────────────────────────────────────────────────────┘
```

Three databases back the panel:

| Store | Holds | Lifetime |
| --- | --- | --- |
| D1 — `users` | Account rows: id, username, display_name, email, role, password_hash | Forever (until user deleted) |
| D1 — `sessions` | Session IDs + token hashes; one row per login | 7-day TTL; revoked on logout/password reset/role demotion |
| D1 — `content_objects` | Metadata for every content object: status, title, type, creator, timestamps, r2_key_base | Forever (until content deleted) |
| D1 — `admin_audit` | One row per admin action | 1 year, pruned hourly by cron |
| R2 — `CONTENT` bucket | Raw JSON bodies for drafts, pending submissions, and published copies | Forever (until content deleted) |

### Two front doors

The admin panel has two layers of access control:

1. **Osler session (always)** — the admin signs in with their Osler credentials (username/email + password). The session token lives in `sessionStorage`; each admin API call sends it as an `Authorization` bearer header. The Worker validates the token *and* checks the user's role on every request, so role changes take effect immediately. This is the only door the app itself enforces.
2. **Cloudflare Access (Zero Trust, optional)** — an operator may additionally put the whole app (or just `/admin*` and the Worker's `/v1/admin/*`) behind Access, authenticating the human via email OTP, Google Workspace, Okta, etc. Access then blocks the request at the edge before Osler ever sees it, and injects the `cf-access-authenticated-user-email` header. Osler does not require it: `AdminShell` renders without the header, in production too, and the header is never an authorization signal (see "`cf-access-authenticated-user-email` is informational" below).

With Access configured, a single compromised factor is never enough: an attacker who phishes the Access identity still needs Osler credentials, and a stolen Osler session token cannot reach `/admin` without also passing Access. Without it, the Osler session and the Worker's per-request role check are the whole gate — which is the supported default for a fresh instance.

### Where state lives

| Concern | Source of truth |
| --- | --- |
| "Am I allowed to see this page?" | Client-side `AdminRouteGuard` reads `identity.user.role`; backend re-checks on every call |
| "Is this content published?" | `content_objects.status = 'published'` in D1 **and** a `published.json` object in R2 at the content's `r2_key_base` |
| "Does this user have an active session?" | `sessions` table in D1, matched by token hash |
| "Who deleted this user?" | `admin_audit` row with `action = 'delete_user'`, `target_id = <user-id>` |

The role in the session JWT is informational only — the backend always re-reads the role from D1. This means a demoted user's next API call fails with 403 even though their token hasn't expired.

---

## 2. Roles and capabilities

Osler has three roles. The role is stored on the `users` table and granted only by an existing admin (or, for the very first admin, by a D1 SQL update — see [§4](#4-booting-your-first-admin)).

| Role | Who has it | What they can do in `/admin` |
| --- | --- | --- |
| `student` (default) | Every newly registered user | No admin access. Sign-in at `/admin` returns "Access Denied". |
| `content_admin` | Trusted editors and contributors | `/admin/content` only: create content, inspect all managed content (read-only), edit/submit/delete their own non-published objects. Cannot publish directly, cannot edit or delete others' work, cannot review, cannot see users, tickets, or audit log. |
| `admin` | Operators / school IT | Everything: dashboard, users, content (all of it, including direct publish and unpublish), review queue, audit log. |
| batch admin (grant) | One batch's coordinator | Their batch only, autonomously: dashboard stats, users, invites, access, review/publishing (incl. pipeline/bulk storage), exams, question banks, curriculum, semesters, announcements, their batch's support tickets, paid grants for their students (plans read-only), their own MCP token, and granting content admins in that batch. No other batch; instance settings/audit/analytics/AI keys/email stay with the instance admin. |
| semester admin (grant) | One semester's coordinator | A batch_admin (or content_admin) grant bound to one semester: everything above confined to that semester — its content, exams, banks, students, tickets, paid grants and stats. Batch-wide rows, bulk storage/pipeline, curriculum writes, the access-request queue and exam folders stay with the whole-batch tier. |
| content admin (grant) | One batch's editors | Authoring in their batch only: own content shelf, submit for review. Cannot publish or see people. |

Batch/content grants are managed in **Batches & semesters → Batch staff**
(username + role + batch + semester; "Whole batch" is the default). A grant holder may keep the plain `student` role —
the grant is the power, and `GET /v1/admin/me` reports it as `scope`
(`global`, `instance`, `batches`, `grants`, active `cohort`/`semester`) next
to the capabilities the shell gates on. Granting is strictly downward, and a
cohort-bound grant replaces any legacy global content-admin tier.

### Capability matrix

The backend derives a set of boolean capabilities from the role and returns them in `GET /v1/admin/me`. The admin shell uses these to show/hide buttons; the backend enforces them again on every write.

| Capability | `student` | `content_admin` | `admin` |
| --- | :---: | :---: | :---: |
| `manageContent` | — | ✓ (own edits, view all) | ✓ (all content) |
| `manageUsers` | — | — | ✓ |
| `manageSessions` | — | — | ✓ |
| `approveContent` | — | — | ✓ |
| `publishDirect` | — | — | ✓ |
| `viewStats` | — | — | ✓ |
| `viewAudit` | — | — | ✓ |

### Role badge colours

Throughout the panel, role and status badges use a consistent colour language:

```
admin          primary   (blue)
content_admin  warning   (amber)
student        muted     (grey)

draft          muted     (grey)
pending        warning   (amber)
published      success   (green)
rejected       destructive (red)
```

When in doubt, the colour tells you the severity.

---

## 3. Authentication flow

This is the end-to-end sequence from "I'm an operator" to "I'm looking at the dashboard":

```
┌────────────┐
│  Browser   │
└─────┬──────┘
      │ 1. GET https://app.example.com/admin
      ▼
┌──────────────────────────────────────────────┐
│  Cloudflare Access (Zero Trust, OPTIONAL)    │
│  • Only if the operator configured it        │
│  • If absent: redirect to identity provider  │
│    (email OTP, Google Workspace, Okta, etc.) │
│  • On success: injects header                │
│    cf-access-authenticated-user-email: …     │
└─────┬────────────────────────────────────────┘
      │ 2. Request reaches Next.js with the header
      ▼
┌──────────────────────────────────────────────┐
│  Next.js admin layout (client component)     │
│  • Static export: no server header read      │
│  • Renders <AdminShell> regardless of header  │
└─────┬────────────────────────────────────────┘
      │ 3. AdminShell renders
      ▼
┌──────────────────────────────────────────────┐
│  AdminShell (client component)               │
│  • Reads sessionStorage for Osler session    │
│  • If absent: renders <LoginScreen>     │
│  • If present: calls GET /v1/admin/me        │
│    - 401/403 → show login prompt             │
│    - 200 but !manageContent → "Access Denied"│
│    - 200 + manageContent → render shell      │
└─────┬────────────────────────────────────────┘
      │ 4. User signs in (if needed) via prompt
      ▼
┌──────────────────────────────────────────────┐
│  Worker /v1/auth/login                        │
│  • Verifies password (PBKDF2 310k iters)     │
│  • Creates session row in D1                 │
│  • Returns HMAC-signed token                 │
└─────┬────────────────────────────────────────┘
      │ 5. Token saved to sessionStorage
      ▼
┌──────────────────────────────────────────────┐
│  Worker /v1/admin/me                          │
│  • Validates token (HMAC + D1 lookup)        │
│  • Reads role from users table               │
│  • Returns identity + capabilities           │
└──────────────────────────────────────────────┘
```

### Token storage

The Osler access token lives only in per-tab `sessionStorage`, **not** a cookie. A separate opaque refresh token is kept in `localStorage` with a 30-day idle expiry:

- It's not sent automatically with every request, so cross-site requests can't ride along on it (CSRF resistance without SameSite gymnastics).
- The admin API client (`adminApi`) explicitly attaches `Authorization: Bearer <token>` to every call.
- A new tab or browser restart exchanges the refresh token for a fresh per-tab access token; cross-tab logouts sync via `BroadcastChannel`.

Same-origin JavaScript can read the refresh token, so sign out on shared machines. The refresh token is revoked server-side when you sign out.

### Session lifecycle

| Event | Effect on sessions |
| --- | --- |
| User signs in | A new session row is inserted with a 7-day `expires_at` |
| User signs out (Sign out button) | Frontend deletes the per-tab session and shared refresh token; the session row is marked revoked |
| Token near expiry | The client rotates it pre-emptively via `POST /v1/auth/refresh` (sliding expiry) — no re-login needed |
| Token expired but within 48-hour grace | `POST /v1/auth/refresh` still accepts it (revoked + reissued) as long as the D1 row is unrevoked |
| Admin resets the user's password | **All** of the user's sessions are revoked |
| Admin changes the user's role | Sessions are *not* automatically revoked; the next API call re-reads role from D1, so elevated/demoted users keep working with their new permissions |
| Admin revokes sessions | All of the user's sessions are revoked |
| Refresh token is idle for 30 days | Refresh token expires; user must sign in again |
| Hourly cron | Prunes expired/revoked session rows from D1 |

### `cf-access-authenticated-user-email` is informational

The header is **not** trusted for authorization and nothing in the app gates on it: `AdminShell` does not read it, and the Worker's `GET /v1/admin/access` merely echoes it back (`{ email }`, `null` when Access is not in front) for an operator who wants to confirm the outer door is wired. If you deployed without Cloudflare Access and then later enabled it, nothing changes about how Osler sessions work; you just gain the outer door. There is no production header check to skip in local development either — `/admin` runs the same with or without Access in front, in every environment.

---

## 4. Booting your first admin

A freshly deployed Osler instance has zero admins. The very first one must be promoted directly in D1, because there's no UI path to grant the `admin` role without an existing admin to grant it.

### Step 1: Register a normal account

Sign up at the main app (e.g. `https://app.example.com/`) with the username, email, and password you want to use as the admin. Use a strong password — this account will be a privileged target.

### Step 2: Promote via wrangler

```bash
cd cloudflare/worker

# Find the user to confirm their id and current role
npx wrangler d1 execute osler-cloud --remote --command \
  "SELECT id, username, role FROM users WHERE username = '<your-username>';"

# Promote
npx wrangler d1 execute osler-cloud --remote --command \
  "UPDATE users SET role = 'admin' WHERE username = '<your-username>';"

# Verify
npx wrangler d1 execute osler-cloud --remote --command \
  "SELECT id, username, role FROM users WHERE username = '<your-username>';"
```

### Step 3: Sign in at `/admin`

Visit `https://app.example.com/admin`. If Cloudflare Access is configured, you'll be asked to authenticate there first. Then sign in with your Osler credentials. You should land on the dashboard.

> **Tip:** Promote at least **two** admins on day one. If you ever lose access to your single admin account (forgotten password, lost 2FA, left the company), recovery requires direct D1 surgery. Two admins means one can recover the other.

### Promoting additional admins later

Once you have a working admin, do all subsequent role changes through the UI ([§7, "Change role"](#change-role)). The D1 path is only for bootstrap and recovery.

---

## 5. The admin shell

Every page under `/admin/*` is wrapped by `AdminShell`. It provides the persistent top bar, the sidebar (on desktop), the theme toggle, and the sign-out button. It also gates the entire experience on authentication.

### Layout

```
┌──────────────────────────────────────────────────────────────────────┐
│ Osler Admin   Admin Panel             cf-email@example.com  You  ☀ ⏏ │  ← top bar (h-12)
├────────────────┬─────────────────────────────────────────────────────┤
│ ◧ Dashboard    │                                                     │
│ ○ Users        │                                                     │
│ ○ Content      │            Main content area                        │
│ ○ Review Queue │            (the page you navigated to)              │
│ ○ Audit Log    │                                                     │
│                │                                                     │
│                │                                                     │
│                │                                                     │
│ ─────────────  │                                                     │
│ ⏏ Sign out     │                                                     │
└────────────────┴─────────────────────────────────────────────────────┘
   sidebar (w-52)         main (flex-1, scrollable)
```

The sidebar is hidden on viewports narrower than `md` (768px). On mobile, navigation collapses to the top bar; you can still reach every page by typing its URL or by using the admin home redirect (see below).

### `/admin` redirects intelligently

Visiting the bare `/admin` URL triggers `AdminHomeRedirect`, which sends you to the right landing page based on your role:

| Role | Redirect target |
| --- | --- |
| `admin` | `/admin/dashboard` |
| `content_admin` | `/admin/content` |

This avoids content admins seeing an "Access Denied" page on the dashboard — they go straight to the one page they can use.

### Sidebar badges

If you're an admin, the "Review Queue" nav item shows a red badge with the current pending count. The shell polls `GET /v1/admin/content/pending` once on mount and shows the count; counts over 99 render as `99+`. This is a passive reminder that submissions are waiting — there is no notification sound or toast.

### Theme toggle

The theme toggle (sun/moon icon) switches between dark and light. Your preference is saved to `localStorage["osler-admin-theme"]` and persists across sessions on the same browser. It is independent of the main app's theme.

### Sign out

The Sign out button clears the per-tab access token and shared refresh token (`clearCloudSession()`). The Worker still has the session row in D1, but it will be pruned by cron. To immediately invalidate the session server-side (e.g. if you suspect the token was observed), use a different device, sign in again, and revoke your other sessions from the Users page — though admins typically can't revoke their *own* sessions from the UI (you'd need to reset your own password, which does revoke all sessions).

### Loading and error states

The shell shows a loading state while it restores the session. There is no Cloudflare Access gate in the shell: with no Access in front (the default), an unsigned visitor gets the login prompt, in production too. If you sign in but your role doesn't include `manageContent`, you see an "Access Denied" screen with a Sign out button — this is the expected behaviour for `student` accounts that wander to `/admin`.

---

The drawing above is the original five-item layout. The real sidebar carries up to
seventeen, because several entries are gated on the role or on a feature switch; the
table below is the full list, taken from
`src/components/osler/admin/admin-shell.tsx`.

### Every page in the panel

| Page | Route | Who sees it | What it does |
| --- | --- | --- | --- |
| Dashboard | `/admin/dashboard` | `admin` | Counts, instance health, recent activity and quick actions; the landing page for a full admin |
| Users | `/admin/users` | `admin` | Accounts, roles, sessions, password resets, email verification, deletion |
| Content | `/admin/content` | every admin role | The Content Studio: drafts, review, publish, R2 browsing, imports and the converters |
| Export | `/admin/export` | every admin role | A printable question booklet (PDF) or CSV from any selection of packs, filtered by topic |
| Social Cards | `/admin/cards` | every admin role | Design a post for a platform and export it as a PNG |
| Review Queue | `/admin/review` | `admin` | Pending submissions to approve or reject; the nav badge is the pending count |
| Exams | `/admin/exams` | `admin`, and only when `engines.exam.enabled` | Schedule exams and read scores (needs the `EXAMS_DB` binding) |
| Support Tickets | `/admin/tickets` | `admin` | Ticket triage, replies and status |
| Pipeline | `/admin/pipeline` | `admin` | The safe publish loop: dry run, publish the batch, undo it |
| Access | `/admin/access` | `admin` | Invites, the join-request queue, the mode preview and the guest kill switch |
| Notifications | `/admin/notifications` | `admin` | Broadcast an announcement to every user; it lands in the notification center |
| Curriculum | `/admin/curriculum` | `admin` | Courses, lectures and the content each lecture links to — the structure students import into the Study Tracker |
| Analytics | `/admin/analytics` | `admin` | Nine panels of usage, performance, content and AI metrics |
| Audit Log | `/admin/audit` | `admin` | The admin action trail, with the chain verification on `/v1/admin/audit/verify` |
| Email | `/admin/email` | `admin` | Transactional email: provider status, delivery log, test sends |
| Settings | `/admin/settings` | every admin role | Appearance, language, AI, access and the rest of the panel's own preferences |

Two more pages exist outside the sidebar: `/admin/content/raw` (the raw file editor
the Content Studio opens for a single object) and `/admin/mcp-authorize` (the MCP
consent screen staff see when an agent asks for a token). `/admin/health` also
still answers, but only as a redirect to the Dashboard's health section.

Sections 6–10 walk through the Dashboard, Users, Content, Review Queue and Audit
Log. The other twelve have their own walkthroughs in §17.

## 6. Dashboard

**Route:** `/admin/dashboard`
**Access:** `admin` only (`AdminRouteGuard requireSuperAdmin`)
**API:** `GET /v1/admin/stats`

The dashboard is a single screen of stat tiles. It exists to give you a quick "is anything on fire?" view before you dive into a specific page.

```
┌─────────────────────┬─────────────────────┐
│  Total Users        │  Active Sessions    │
│       1,247         │        83           │
│  (primary / blue)   │  (info / blue)      │
├─────────────────────┼─────────────────────┤
│  Published Content  │  Pending Review     │
│        312          │         5           │
│  (success / green)  │  (warning / amber)  │
└─────────────────────┴─────────────────────┘
```

### What each tile means

| Tile | D1 source | Notes |
| --- | --- | --- |
| Total Users | `SELECT COUNT(*) FROM users` | Includes deleted? No — deletion removes the row. |
| Active Sessions | `SELECT COUNT(*) FROM sessions WHERE revoked_at IS NULL AND expires_at > now` | A signed-in user with multiple devices counts once per session. |
| Published Content | `SELECT COUNT(*) FROM content_objects WHERE status = 'published'` | Matches the count in the Content → Published tab. |
| Pending Review | `SELECT COUNT(*) FROM content_objects WHERE status = 'pending'` | Drives the sidebar badge. Turns amber (warning colour) when > 0. |

The tile colours aren't decorative: amber on Pending Review is your visual cue to go to the Review Queue.

### What the dashboard does *not* show

- Per-user activity (use the Users page + Audit Log instead)
- Real-user performance & error rates (use the **Analytics** page at `/admin/analytics` — Core Web Vitals, top pages, JS errors, API latency)
- Storage usage (check R2 in the Cloudflare dashboard)
- Worker-level error rates (check the Worker logs — see [`hosting.md` §11](./hosting.md#11-operating--monitoring))

### Refreshing

There is no manual refresh button and no auto-refresh. To refresh, navigate away and back, or press Ctrl/Cmd+R. Stats are fetched once on mount.

---

## 7. Users

**Route:** `/admin/users`
**Access:** `admin` only
**API:** `GET /v1/admin/users`, `GET /v1/admin/users/:id`, `PATCH /v1/admin/users/:id`, `POST /v1/admin/users/:id/reset-password`, `PATCH /v1/admin/users/:id/email-verification`, `DELETE /v1/admin/users/:id`, `GET /v1/admin/users/:id/sessions`, `DELETE /v1/admin/users/:id/sessions`

The Users page is your directory and control panel for every registered account. It's the most powerful page in the panel — every action here is audit-logged, and most are irreversible.

### Page layout

```
┌──────────────────────────────────────────────────────────────────────┐
│  Users                                                                │
│  Manage all registered accounts.                                      │
├──────────────────────────────────────────────────────────────────────┤
│  [🔍 Search users…]              1,247 users                          │
├──────────────┬────────┬──────────────────┬──────────┬────────────────┤
│ User         │ Role   │ Email            │ Joined   │ Actions        │
├──────────────┼────────┼──────────────────┼──────────┼────────────────┤
│ Jane Doe     │ Admin  │ jane@example.com │ 03/04/24 │ ChangeRole ▾   │
│ @jane                                          Reset password        │
│                                                 Delete user          │
├──────────────┼────────┼──────────────────┼──────────┼────────────────┤
│ ...                                                                   │
├──────────────────────────────────────────────────────────────────────┤
│                       ◀  1 / 50  ▶                                    │
└──────────────────────────────────────────────────────────────────────┘
```

### Search

The search box accepts free text and matches against three columns with `LIKE` wildcards:

- `username`
- `display_name`
- `email`

The `LIKE` wildcards in your query (`%`, `_`) are escaped before being passed to SQL — you can search for the literal string `100%` without surprising results.

Search is debounced at 350ms. Typing pauses longer than that trigger a fresh query and reset pagination to page 1. There is no exact-match mode; partial matches always come back.

### Pagination

Pages are 25 users each. The pagination control is hidden unless there's more than one page. The total user count is shown next to the search box.

The `total` value comes from a `COUNT(*)` query on the server, so it reflects the full user base, not just the current search result.

### Change role

<a id="change-role"></a>

Clicking "Change role" opens a dropdown with three options: Student, Content Admin, Admin. The user's current role is greyed out.

When you pick a new role:

1. `PATCH /v1/admin/users/:id { role }` is called.
2. The server validates:
   - You can't demote yourself (prevents self-lockout).
   - The target user must exist.
   - The new role must be one of the three allowed values.
3. The user row is updated in D1.
4. An `admin_audit` row is written with `action = 'change_role'` and `detail = { from, to }`.
5. The user's existing sessions remain valid — but their *next* API call reads the new role from D1, so their capabilities update immediately.

> **Note:** Changing someone from `admin` to `student` while they're sitting on the dashboard doesn't kick them out — the page they're already viewing is rendered. Their *next* navigation or API call will fail with 403 and the shell will redirect them.

### Reset password

The Reset password button opens a dialog asking for a new password (visible, not masked — the assumption is you'll read it to the user or paste it into a secure channel). The Submit button is disabled until the password is at least 10 characters long; the backend additionally requires **≥2 character classes** (lowercase, uppercase, digit, symbol) and rejects anything weaker.

On submit:

1. `POST /v1/admin/users/:id/reset-password { password }` is called.
2. The server hashes the password with PBKDF2 (310k iterations) and updates `users.password_hash`.
3. **All** of the user's sessions are revoked. Their existing tabs stop working immediately.
4. An `admin_audit` row is written with `action = 'reset_password'`.
5. The user must sign in again with the new password.

The user is not notified by email - that's a deliberate choice (we don't want to leak the fact that an admin reset their password to anyone who can read their inbox). Communicate the new password to them out-of-band.

### Email verification (manual flip)

The user's detail view shows an **Email verified** badge next to the profile fields, with a *Mark verified / Mark unverified* button. This exists for instances **without** a transactional email provider: an unverified email blocks password sign-in (a fresh link can't go out, so there is no self-serve path) and blocks Google sign-in from linking onto the password account ("This email is already linked to a password account that has not been verified"). Note that *Mark unverified* now locks the user out of password sign-in until they verify — use it deliberately.

When you mark an address verified:

1. `PATCH /v1/admin/users/:id/email-verification { verified: true }` is called.
2. `users.email_verified_at` is set (or cleared when un-verifying).
3. An `admin_audit` row is written with action `verify_email` or `unverify_email`.
4. The user can immediately sign in with Google on that address; existing sessions are unaffected.

Only vouch for addresses you control or can confirm - marking an address verified asserts its ownership. If you later add Resend (`RESEND_API_KEY`, `EMAIL_FROM`, `APP_ORIGIN`), prefer the normal emailed verification flow and use this button only as a fallback.

### A student's email address (there is no button, and why)

There is no route that changes another person's email address. That is a deliberate gap, not an oversight, and it is worth knowing where it bites.

An account created through Google has no password (`has_password = 0`). The app will not let such an account move its address — or gain a first password — without proving the address it already holds, by typing a code mailed to it. On an instance with **no email provider configured** there is no way to send that code, so the app refuses the change outright and the student sees:

> This instance has no email provider, so the address on this account cannot be changed from here. Ask whoever runs this instance.

That sentence points at you, and today the honest answer is that you have no supported way to carry it out either.

**What you can do:** set a password (Reset password). That gives the student a way in that is not tied to the address, and it also unblocks them moving the address themselves — a password is the proof the address change asks for, so once they have one they can do it from Settings. It does not change the address for them.

**What you cannot do from the panel:** change the address. Editing the row by hand (`UPDATE users SET email = ...`) is not a supported path: it skips the uniqueness check, leaves `email_verified_at` describing an address the account no longer holds, and tells nobody — including the person whose address was removed.

**The route, if it is ever added** (`POST /v1/admin/users/:id/email`), has to decide three things, which is why it is not a five-minute change:

- **The verification stamp.** The admin is vouching for the address, the way *Mark verified* already does, so the route should set `email_verified_at` in the same write and record in the audit row that an admin vouched rather than the owner.
- **Who gets told.** The old address should receive the same notice a self-service change sends, because it is the only warning the previous owner gets — and that notice is what makes the route safe to use on a support request.
- **What uniqueness means.** `users.email` is unique across the whole deployment, and a cohort is a tenant dimension inside one deployment, so an address already held by another cohort's account is still taken. The route must refuse with the same 409 the self-service path uses, and must not be able to "move" an address between cohorts by reassigning a row.

### Delete user

The Delete user button opens a confirmation dialog: "Delete {name}? This will permanently remove their account and all data."

On confirm:

1. `DELETE /v1/admin/users/:id` is called.
2. The server validates that you're not deleting yourself (prevents self-deletion).
3. The user row is deleted from D1.
4. All of the user's sessions are deleted.
5. Any `content_objects` they created are **reassigned to the acting admin** (`created_by` is updated to your user ID). The content itself is preserved.
6. An `admin_audit` row is written with `action = 'delete_user'`, `detail = { username, displayName, contentReassignedTo }`.

Deletion is irreversible. The user's local IndexedDB data on their devices is not wiped (we have no way to reach it), but their cloud-synced progress documents are deleted with the account.

> **Content reassignment matters:** if the deleted user had authored published content, that content stays published and the audit log will now show *you* as the owner. This is intentional — students reading the content shouldn't see it disappear because the author left the school.

### View active sessions & revoke

The Users table doesn't show sessions inline — sessions are a per-user detail. To view or revoke a user's sessions, you'd typically open the user's detail view via `GET /v1/admin/users/:id`, which returns `activeSessionCount` and the user's content. The session list itself comes from `GET /v1/admin/users/:id/sessions` and shows `created_at`, `expires_at`, and `revoked_at` for each session row.

Revoking sessions calls `DELETE /v1/admin/users/:id/sessions`, which marks all of the user's non-revoked sessions as revoked. The user's existing tabs stop working on their next API call. An `admin_audit` row with `action = 'revoke_sessions'` is written.

Use this when:

- A user reports a lost device
- You suspect a session token was leaked (e.g. shared screen recording)
- You're about to delete the user and want to be sure they can't sign in mid-deletion

### Self-protection rules

The UI prevents several self-inflicted wounds:

| Action | Allowed on self? | Why |
| --- | --- | --- |
| Change role (demote) | No | You'd lock yourself out |
| Change role (no-op to current) | UI disables | Nothing to do |
| Delete user | No | You'd delete your own access |
| Reset own password | Yes (but rare) | Not self-locked; revokes all your sessions |

The backend re-validates each of these — even if you craft a custom HTTP request, the Worker rejects self-demotion and self-deletion.

---

## 8. Content

**Route:** `/admin/content` (browser) and `/admin/content/:id` (editor)
**Access:** `admin` + `content_admin`
**API:** `GET /v1/admin/content?status=…`, `POST /v1/admin/content`, `GET /v1/admin/content/:id`, `PUT /v1/admin/content/:id/draft`, `POST /v1/admin/content/:id/submit`, `POST /v1/admin/content/:id/publish`, `POST /v1/admin/content/:id/unpublish`, `DELETE /v1/admin/content/:id`

The Content page is where R2-backed content objects are created and edited. This is the *only* page a `content_admin` can see, and it's where most of the day-to-day editorial work happens.

> **Static content vs. admin content:** Osler ships with a static content folder bundled into the app (quizzes, flashcards, etc.). The admin Content panel manages *additional* R2-backed content. If R2 is not bound to the Worker (no `CONTENT` binding), the page shows a "Content storage is not configured" warning instead of the browser. See [`cloudflare-backend.md`](./cloudflare-backend.md) for binding instructions.

### Browser layout

```
┌──────────────────────────────────────────────────────────────────────┐
│  Content                                                              │
│  Create and manage R2-backed content objects.                         │
├──────────────────────────────────────────────────────────────────────┤
│  Published │ Drafts │ Pending │ Rejected              [+ New content]│
├──────────────┬────────┬───────────┬────────┬──────────┬──────────────┤
│ Title        │ Type   │ Status    │ Author │ Updated  │              │
├──────────────┼────────┼───────────┼────────┼──────────┼──────────────┤
│ Cardiology   │ library│ Published │ @jane  │ 04/12/24 │ [Edit]       │
│ 101          │        │           │        │          │              │
├──────────────┼────────┼───────────┼────────┼──────────┼──────────────┤
│ ...                                                                   │
└──────────────────────────────────────────────────────────────────────┘
```

### Tabs

Four tabs partition the browser by status:

| Tab | Status filter | Who sees what |
| --- | --- | --- |
| **Published** | `status = 'published'` | `admin`: all. `content_admin`: all published (read-only for content they didn't author). |
| **Drafts** | `status = 'draft'` | `admin`: all drafts. `content_admin`: only their own drafts. |
| **Pending** | `status = 'pending'` | `admin`: all pending. `content_admin`: only their own pending submissions. |
| **Rejected** | `status = 'rejected'` | `admin`: all rejected. `content_admin`: only their own rejected work, with the rejection reason visible. |

The count per tab is implicit — there are no count badges on the tabs themselves. If a tab is empty, you see an "No content yet." empty state.

Clicking any row navigates to that content's editor page at `/admin/content/:id`.

### Create new content

The "+ New content" button opens a dialog asking for three fields:

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| Title | Free text | (empty) | Required. Will appear in the browser and as the editor's header. |
| Content type | Select | `library` | One of: `quiz`, `bank`, `flashcard`, `written`, `mixed`, `osce`, `library`, `video`. |
| Language | Select | `en` | One of: `en` (English), `ar` (العربية). |

On Create:

1. `POST /v1/admin/content { contentType, title, language }` is called.
2. The server inserts a row into `content_objects` with `status = 'draft'`, `created_by = <your user id>`, and a fresh `r2_key_base` (UUID-like).
3. An empty draft JSON body (`{}`) is written to R2 at `<r2_key_base>/draft.json`.
4. An `admin_audit` row with `action = 'create_content'` is written.
5. You're redirected to `/admin/content/:id` (the editor).

### The editor

```
┌──────────────────────────────────────────────────────────────────────┐
│ ◀  Cardiology 101  published        [Form|Code] [Save] [Submit] …   │
├──────────────┬───────────────────────────────────────────────────────┤
│ Type         │  ┌ Blocks ─────────────────── 20 ▾ ── [Split] ─────┐  │
│  quiz        │  │ 4 blocks — last block holds 14 items            │  │
│              │  └─────────────────────────────────────────────────┘  │
│ Language     │  ┌ Chapters ────────────────── [+ Chapter] [Paste] ─┐  │
│  en          │  │ ▾ Block 1                                      │  │
│              │  │    ID      [ch-block-1          ]               │  │
│ Created by   │  │    Title   [Arrhythmias         ]               │  │
│  @jane       │  │    Start   [1]   End  [20]                      │  │
│              │  │ ▸ Block 2: Arrhythmias · Block 2                │  │
│ Updated      │  │ ▸ Block 3: Arrhythmias · Block 2                │  │
│  04/12/24    │  └─────────────────────────────────────────────────┘  │
│  10:42       │  ┌ Questions (74) ────────────── [Collapse] [Paste] ┐ │
│              │  │ ▸ Question 1: What is the …          ⌃ ⌄ ⋯ 🗑    │ │
│              │  │ ▾ Question 2: A 45-year-old man…   ⌃ ⌄ ⋯ 🗑    │ │
│              │  │     Stem    ┌──────────────────────┐            │ │
│              │  │             │ rich text (Markdown) │            │ │
│              │  │             └──────────────────────┘            │ │
│              │  │     Choices  ( ) A …  (•) B …  [Add image]     │ │
│              │  │     Explain  ┌──────────────────────┐            │ │
│              │  │             └──────────────────────┘            │ │
│              │  │     Tags     [arrhythmia ×][+ Add tag…]         │ │
│              │  └─────────────────────────────────────────────────┘  │
└──────────────┴───────────────────────────────────────────────────────┘
```

The editor has two modes, switchable at the top of the body:

- **Form** (default) — a structured editor picked by the *shape* of the parsed JSON, not by the declared content type. A file with `passages` opens the passage editor; one with `questions` opens the question editor; one with both opens both; `prompts` opens the written editor; `cards`/`decks` the flashcard editor; `stations` the OSCE editor; `videos` the video editor; Markdown/HTML/PDF/EPUB bodies open the library article editor.
- **Code** — a plain JSON textarea over the same body. Use it for bulk structural edits, for a file shape the form editor doesn't recognise, or as an escape hatch when a form field can't express something.

Both modes write the same body, so you can switch freely and nothing is lost.

#### Rich text

Stems, answers, explanations, prompt text, article bodies, and every other long-text field use a Milkdown WYSIWYG editor with Markdown support — bold, italic, inline code, tables, and Mermaid diagrams. It is loaded lazily on first use, so opening a large bank doesn't stall on the editor bundle. Images pasted from the clipboard or dropped onto an image field upload straight to the pack's R2 folder and insert as a relative `images/<name>` reference.

#### Reordering

Every list — questions, passages, prompts, cards, subdecks, decks, stations, OSCE questions, written sub-questions, video chapters, chapters — can be reordered three ways:

- **Drag** the `⋮⋮` grip onto its new position. A primary rule marks the insertion point; it sits outside the row so nothing reflows mid-drag. Drops are scoped to the list they started in, so you can't accidentally drop a question into a different passage's list.
- The **↑ / ↓** buttons, which also give keyboard and screen-reader users a reordering path (HTML5 drag is pointer-only).
- **Cut and paste** the whole list elsewhere (see below).

#### Collapse and expand

Long lists start **fully collapsed** past 30 items, and each row shows a one-line preview of its text so a 600-question bank is still navigable. **Collapse** / **Expand** fold or unfold the entire list at once. Collapse state is keyed by item id, so it survives reordering and deletion.

#### Copy, duplicate, and paste

The `⋯` menu on any row offers:

- **Copy** — puts the item on the system clipboard as namespaced plain text.
- **Duplicate** — inserts an independent copy directly below, with a fresh id on the item *and* every nested item.
- **Paste below** — inserts whatever is on the clipboard directly below this row.

The **Paste** button in a list's toolbar appends to the end of the list instead.

Pasting works across lists and across packs — copy a question from a cardiology bank and paste it into a physiology bank, or into the questions of a different passage. Because the payload is plain text, pasting into Slack, an email, or a notes app shows the same JSON any other tool would. Paste also accepts bare JSON you copied elsewhere: a single object, an array of objects, or a `{ "questions": [...] }`-style fragment all land correctly.

Every pasted and duplicated item gets **new ids**. Editing a duplicate never mutates the original.

#### Blocks (20-item chapters)

The **Blocks** panel sits above the chapter list and implements the house standard for splitting a pack into blocks a student can filter a session by.

- With **no chapters** on the pack, it splits the whole pool into `Block 1 … Block N` of the chosen size (20 by default; 10 and 50 also available).
- With **chapters** on the pack, it subdivides *each chapter* into blocks, keeping the chapter's name: a 38-item "Arrhythmias" chapter becomes `Arrhythmias · Block 1` and `Arrhythmias · Block 2`. Chapters that already fit inside one block are left exactly as they are.
- The last block always takes the remainder, so a 74-item pack becomes 20 / 20 / 20 / 14. Blocks are never rebalanced to look even.
- **Remove blocks** deletes a machine-generated block list and restores the hand-authored chapters.

The split is idempotent — running it on an already-split pack changes nothing, so the button never has to be hidden behind a comparison you have to trust.

Block positions count **items, not containers**: in a bank pack a passage contributes one position per sub-question, and a mixed pack interleaves questions, passages, and prompts in pool order — the same order the student player walks.

#### Auto-save

As you type, the editor debounces a save call every 2 seconds (configurable under Settings → Behavior). If the autosave fails (network drop, expired session), nothing is shown — it's silent. The explicit "Save draft" button is your reliable save; the autosave is a convenience. The "●" indicator next to the status appears when there are unsaved changes.

#### Save draft

`PUT /v1/admin/content/:id/draft` writes the current body to R2 at `<r2_key_base>/draft.json` and updates `content_objects.updated_at`. The status doesn't change. This action is *not* audit-logged (it would flood the log).

#### Submit for review

`POST /v1/admin/content/:id/submit` does:

1. Saves the current draft (so what you submitted is what's stored).
2. Copies the draft body to `<r2_key_base>/pending.json` in R2.
3. Sets `content_objects.status = 'pending'`, `submitted_at = now`, `reviewed_by = null`, `reviewed_at = null`, `rejection_reason = null`.
4. Writes `admin_audit` with `action = 'submit_content'`.
5. The editor textarea becomes read-only (you can't edit while pending review).

Once submitted, the content shows up in admins' Review Queue. To make further changes after submission, an admin must first approve or reject it.

#### Publish directly (admin only)

`POST /v1/admin/content/:id/publish` is the admin shortcut. It does:

1. Saves the current draft.
2. Copies the draft body to both `<r2_key_base>/pending.json` (for the audit trail) and `<r2_key_base>/published.json`.
3. Sets `status = 'published'`, `submitted_at = now`, `reviewed_by = <you>`, `reviewed_at = now`.
4. Writes `admin_audit` with `action = 'publish_direct'`.

This bypasses the review queue entirely. Use it for trusted admin-authored content where editorial review would be theatre.

#### Unpublish (admin only)

`POST /v1/admin/content/:id/unpublish` reverts published content back to draft. It does:

1. Deletes the student-facing hybrid copy from `content-files/` (if the object was hybrid-published).
2. Sets `status = 'draft'` and clears `published_r2_key`.
3. Regenerates the category manifest so students stop being served the file.
4. Writes `admin_audit` with `action = 'unpublish'`.

The managed `published.json` under `<r2_key_base>/` is retained so re-publishing doesn't require re-uploading. Students stop seeing the content immediately — both because the app reads `status` from D1 and because the student-facing R2 copy is gone.

#### Delete

`DELETE /v1/admin/content/:id` removes:

- The `content_objects` row from D1.
- All R2 objects at `<r2_key_base>/` (draft, pending, published).
- The student-facing hybrid copy at `published_r2_key` (if any).
- Regenerates the category manifest so the pack disappears from students immediately.

Deletion is irreversible. An `admin_audit` row with `action = 'delete_content'` is written. Admins can delete any content; `content_admin`s can only delete their own.

#### Rejection banner

If the content's status is `rejected`, a red banner appears under the top bar showing the rejection reason (`rejection_reason` from D1). Read it, fix the issue, and resubmit.

#### Read-only mode while pending

When `status = 'pending'`, every field becomes read-only: the rich-text fields go inert, and the per-row Copy / Duplicate / Paste / Move / Delete controls are replaced by a plain read-only row. The Submit button is hidden; only Save (no-op effectively), Publish (admin only), and Delete are available. This prevents an editor from changing content out from under a reviewer.

Note that Code mode is also read-only while pending — a JSON textarea would be just as much of a way to change the content as the form.

---

## 9. Review Queue

**Route:** `/admin/review` (queue) and `/admin/review/:id` (diff view)
**Access:** `admin` only
**API:** `GET /v1/admin/content/pending`, `GET /v1/admin/content/:id/diff`, `POST /v1/admin/content/:id/approve`, `POST /v1/admin/content/:id/reject`

The Review Queue is the editorial inbox. Every submission that's waiting for a decision lands here, in reverse-chronological order.

### Queue layout

```
┌──────────────────────────────────────────────────────────────────────┐
│  Review Queue                                                         │
│  Approve or reject content submissions from contributors.             │
├──────────────────────────────────────────────────────────────────────┤
│ ┌──────────────────────────────────────────────────────────────────┐ │
│ │ Cardiology 101                                                   │ │
│ │ library  •  Submitted by @jane  •  Submitted 04/12/24            │ │
│ │                              [Diff] [Approve] [Reject]           │ │
│ └──────────────────────────────────────────────────────────────────┘ │
│ ┌──────────────────────────────────────────────────────────────────┐ │
│ │ Pulmonary Quiz v2                                                │ │
│ │ quiz     •  Submitted by @sam   •  Submitted 04/13/24            │ │
│ │                              [Diff] [Approve] [Reject]           │ │
│ └──────────────────────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────────────┘
```

If the queue is empty, you see an "All clear — nothing to review." empty state with a clipboard icon. The sidebar badge also disappears when the count hits zero.

### One-click approve

The green Approve button on each row does the most common action in one click:

1. `POST /v1/admin/content/:id/approve` is called.
2. The server copies `<r2_key_base>/pending.json` to `<r2_key_base>/published.json`.
3. `status = 'published'`, `reviewed_by = <you>`, `reviewed_at = now`, `rejection_reason = null`.
4. `admin_audit` row with `action = 'approve'`.
5. The row is removed from the queue view.

No confirmation dialog — approving is intentional and immediate. If you misclick, use the Content page to unpublish.

### Reject

The Reject button (red outline) navigates to the diff page (`/admin/review/:id`), where the full rejection flow lives. Rejecting requires a reason; you can't just say "no".

### Diff view

```
┌──────────────────────────────────────────────────────────────────────┐
│ ◀  Cardiology 101  Submitted by @jane      [Approve] [Reject]        │
├───────────────────────────────────┬──────────────────────────────────┤
│ CURRENTLY PUBLISHED               │ SUBMITTED VERSION                │
├───────────────────────────────────┼──────────────────────────────────┤
│ {                                 │ {                                │
│   "title": "Cardiology 101",      │   "title": "Cardiology 101",     │
│   "items": [                      │   "items": [                     │
│   "items": [                      │     { "q": "What is…", "a": "…" },│
│     { "q": "What is…", "a": "…" } │     { "q": "New Q", "a": "…" }   │ ← added (green)
│   ]                               │   ]                              │
│ }                                 │ }                                │
└───────────────────────────────────┴──────────────────────────────────┘
```

The diff is a simple line-by-line comparison. Changed lines are highlighted:

- **Left column (currently published):** removed lines are highlighted red.
- **Right column (submitted version):** added lines are highlighted green.

If the content has no published version yet (first submission), the left column header reads "No published version yet." and shows an empty pane.

Both sides are pretty-printed JSON — if parsing fails (invalid JSON), the raw text is shown instead. This is helpful when reviewing a submission that breaks the schema.

### Reject flow

Clicking Reject in the diff view opens a dialog with a textarea for the rejection reason. The reason is required and free-text; "Explain what needs to be changed…" is the placeholder.

On confirm:

1. `POST /v1/admin/content/:id/reject { reason }` is called.
2. `status = 'rejected'`, `reviewed_by = <you>`, `reviewed_at = now`, `rejection_reason = <your reason>`.
3. The pending copy is **not** deleted from R2 — it stays at `<r2_key_base>/pending.json` so the author can see exactly what was reviewed.
4. `admin_audit` row with `action = 'reject'`, `detail = { reason }`.
5. You're redirected back to the queue.

The author will see the rejection reason in their Content → Rejected tab and in the editor's red banner.

### What approve/reject do *not* do

- They don't notify the author by email. The author has to come back and check.
- They don't delete the draft. The author can edit the draft and resubmit (which creates a new pending copy, overwriting the previous one).
- They don't touch the published copy on reject (nothing changes for students).
- They don't allow re-review of an already-approved submission. Once approved, the content is published; further changes require a new submission.

---

## 10. Audit Log

**Route:** `/admin/audit`
**Access:** `admin` only
**API:** `GET /v1/admin/audit?page=…&action=…`

The Audit Log is the immutable trail of every administrative action. It's there for accountability, post-incident investigation, and compliance. Treat it as a write-only log from the panel's perspective — entries can only be added (by performing actions) or pruned (by the hourly cron, after 1 year).

### Page layout

```
┌──────────────────────────────────────────────────────────────────────┐
│  Audit Log                                                            │
│  Immutable trail of every administrative action.                      │
├──────────────────────────────────────────────────────────────────────┤
│  Filter by action  [All actions ▾]                  1,438 entries     │
├──────────────────┬─────────────┬──────────────┬────────┬─────────────┤
│ When             │ Actor       │ Action       │ Target │ Detail      │
├──────────────────┼─────────────┼──────────────┼────────┼─────────────┤
│ 04/13/24 14:02   │ Jane Doe    │ change_role  │ abc123 │ {"from":    │
│                  │ @jane       │              │        │  "student", │
│                  │             │              │        │  "to":      │
│                  │             │              │        │  "content_…│
├──────────────────┼─────────────┼──────────────┼────────┼─────────────┤
│ ...                                                                   │
├──────────────────────────────────────────────────────────────────────┤
│            ◀  3 / 29  (1,438 entries)  ▶                              │
└──────────────────────────────────────────────────────────────────────┘
```

### Columns

| Column | Source | Notes |
| --- | --- | --- |
| When | `created_at` | Formatted with `toLocaleString()` in the viewer's locale. |
| Actor | `actor_display_name` + `actor_username` | "Unknown actor" if the actor's account was deleted. |
| Action | `action` | Rendered as a coloured, monospace badge. |
| Target | `target_id` | The user ID or content ID the action was performed on. `—` if not applicable. |
| Detail | `detail` (JSON) | Free-form per-action payload; see [§12](#12-audit-log-reference). |

### Filter

The action filter is a dropdown with 12 options:

- All actions (default)
- Role changes (`change_role`)
- User deletions (`delete_user`)
- Password resets (`reset_password`)
- Session revocations (`revoke_sessions`)
- Content created (`create_content`)
- Content submitted (`submit_content`)
- Content approved (`approve`)
- Content rejected (`reject`)
- Content published directly (`publish_direct`)
- Content unpublished (`unpublish`)
- Content deleted (`delete_content`)

Selecting a filter resets to page 1. The total count updates to reflect the filtered set.

### Pagination

Pages are 50 entries each. The footer shows current page / total pages and the total entry count. Use the chevron buttons to navigate; there's no jump-to-page control.

### Detail payloads

Each entry's `detail` is a JSON object whose shape depends on the action. The full reference is in [§12](#12-audit-log-reference). The Detail column pretty-prints the JSON inline in a scrollable monospace block.

### Retention

Audit entries are retained for 1 year. The Worker's hourly cron (`crons = ["0 * * * *"]` in `wrangler.toml`) runs a `DELETE FROM admin_audit WHERE created_at < ?` sweep on each tick. The pruning is opportunistic — entries slightly older than 1 year may persist until the next cron run, but never longer than ~1 hour past their first birthday.

If you need longer retention for compliance, take periodic D1 exports (see [`hosting.md` §11, Backups](./hosting.md#11-operating--monitoring)).

---

## 11. The content lifecycle

The content workflow is a state machine with five states and six transitions. Admins have access to all transitions; `content_admin`s have access to a subset.

```
                       ┌─────────────────────────────┐
                       │                              │
                       ▼                              │
   ┌────────┐  submit   ┌─────────┐  approve   ┌───────────┐
   │ draft  │ ────────▶ │ pending │ ─────────▶ │ published │
   └────────┘           └─────────┘            └───────────┘
        ▲                   │                       │
        │                   │ reject                │ unpublish (admin)
        │                   ▼                       │
        │              ┌──────────┐                 │
        │              │ rejected │                 │
        │              └──────────┘                 │
        │                   │                       │
        │   (edit + resubmit, overwrites pending)   │
        └───────────────────┘                       │
        │                                           │
        └───────────────────────────────────────────┘
                  (status reverts to draft)
```

### Transition matrix

| From | To | Trigger | Who | R2 effect |
| --- | --- | --- | --- | --- |
| (new) | `draft` | Create content | admin, content_admin | Write `<base>/draft.json` |
| `draft` | `pending` | Submit for review | admin, content_admin | Copy draft → `<base>/pending.json` |
| `pending` | `published` | Approve (review queue) | admin | Copy pending → `<base>/published.json` |
| `pending` | `rejected` | Reject (with reason) | admin | No R2 change |
| `draft` | `published` | Publish directly (admin shortcut) | admin | Copy draft → pending + published |
| `published` | `draft` | Unpublish (admin) | admin | No R2 change (published copy retained) |
| `rejected` | `pending` | Edit + resubmit | admin, content_admin | Overwrite `<base>/pending.json` |
| any | (deleted) | Delete content | admin (any), content_admin (own) | Remove all R2 objects under `<base>/` |

### R2 key layout

Each content object has a unique `r2_key_base` (a UUID-like string assigned at creation). R2 stores up to three JSON objects per content:

```
<base>/draft.json       ← always present, what the editor shows
<base>/pending.json     ← present after first submit; overwritten on resubmit
<base>/published.json   ← present once published; retained after unpublish
```

The published copy is **never** overwritten by a draft save — only by an explicit publish action (direct or via approval). This means students always see a consistent version even while an author is mid-edit.

### What students see

Students see only `status = 'published'` content. The app fetches the published JSON from R2 via a public read endpoint (cached on the edge). Changes to draft or pending states are invisible to students.

When you unpublish, students stop seeing the content within the cache TTL (usually minutes). When you delete, the R2 objects go away too — any cached copies in service workers will be replaced on next fetch.

### Author visibility

| Status | content_admin sees |
| --- | --- |
| `draft` | Only their own drafts |
| `pending` | Only their own pending submissions |
| `published` | All published content (read-only for others' work) |
| `rejected` | Only their own rejected content (with rejection reason) |

`admin` sees everything regardless of authorship. There is no "private" content — once published, every admin and content_admin can read the body.

---

## 12. Common admin workflows

Step-by-step recipes for the tasks you'll actually do.

### Workflow: Promote a user to `content_admin`

A new contributor has joined the editorial team.

1. Visit `/admin/users`.
2. Search for the user by username, display name, or email.
3. Click "Change role" on their row.
4. Select "Content Admin" from the dropdown.
5. Confirm the toast appears ("Role changed: <name> → Content Admin").
6. Tell the user to visit `/admin` and sign in. They'll land on `/admin/content`.
7. (Optional) Check the Audit Log → filter by "Role changes" to confirm the entry was written.

> **What changes for the user:** They can now create and edit content, submit it for review, and see published content. They can't publish directly, can't see other users, can't review others' submissions, and can't see the audit log.

### Workflow: Approve a pending article

A contributor submitted a new quiz.

1. Visit `/admin/review` (or look at the sidebar badge count).
2. Click "Diff" on the submission row to open the diff view.
3. Review the submitted version (right pane) against the currently published version (left pane, may be empty).
4. If acceptable, click "Approve" — done. The content is now published.
5. If not acceptable, click "Reject", type a clear reason ("Question 3 has no correct answer", "Citation needed for the stat in item 5"), and confirm.
6. The contributor will see the rejection in their Rejected tab and the editor banner. They edit, resubmit, and you repeat.

### Workflow: Publish content directly (skip review)

You (an admin) wrote some content and want it live immediately.

1. Visit `/admin/content` → Drafts tab.
2. Either click an existing draft, or click "+ New content" to create one.
3. In the editor, paste your JSON body.
4. Click "Publish directly" (the upload icon, top right).
5. The status changes to "published". The content is live.

No review queue entry is created. The audit log records `publish_direct` so there's still a trail.

### Workflow: Unpublish and re-edit a live article

A published article has an error.

1. Visit `/admin/content` → Published tab.
2. Click the row to open the editor.
3. Click "Save draft" first (so you have the current body in the editor).
4. Click the kebab menu / unpublish action — *note: unpublish is exposed via the API, not a visible button in the editor toolbar; in the current build, unpublish is invoked via the API directly. If you need to unpublish, see [§13](#13-d1-sql-cheatsheet-for-operators) for the API call, or use the unpublish button if your build exposes it*.
5. The status reverts to `draft`. Students no longer see the content.
6. Edit the JSON, save, then click "Publish directly" to push the corrected version live.

The old published JSON remains in R2 but is no longer referenced by the app.

### Workflow: Investigate suspicious activity

You got an alert that someone reset a password at 3 a.m. — and it wasn't you.

1. Visit `/admin/audit` → filter by "Password resets".
2. Find the entry with the suspicious timestamp. Note the actor and target.
3. If the actor's account is compromised:
   - Go to `/admin/users`, search for the actor.
   - Click "Reset password" and set a strong new password. This revokes all their sessions.
   - Then click "Reset password" on any accounts they may have changed roles on (filter the audit log by "Role changes" with the same time window).
4. If a non-admin somehow performed the action (shouldn't be possible — every admin endpoint checks role), the audit log will show "Unknown actor" — investigate via D1 directly (see [§13](#13-d1-sql-cheatsheet-for-operators)).
5. Document the incident. The audit log is your forensic record.

### Workflow: Onboard a batch of content editors

You're standing up the editorial team for a new semester.

1. Have each editor register a normal account at the main app.
2. Collect their usernames.
3. For each: visit `/admin/users`, search, change role to Content Admin.
4. (Optional) Send each editor their first assignment: "Create one `library` content object about topic X and submit it for review."
5. Watch the Review Queue as submissions come in.

For large batches (10+ editors), consider scripting the role changes via D1 (see [§13](#13-d1-sql-cheatsheet-for-operators)) — but be aware that bypassing the API means no audit log entries are written.

### Workflow: Reset a locked-out user

A student forgot their password and is locked out.

1. Visit `/admin/users`, search by username or email.
2. Click "Reset password".
3. Generate a strong password (10+ chars, ≥2 char classes). You can use a password manager or `openssl rand -base64 18`.
4. Paste it into the dialog and confirm.
5. Communicate the new password to the user out-of-band (in person, via your school's official email, etc.).
6. All their existing sessions are revoked — they must sign in fresh with the new password.

> **Email is not sent automatically.** Osler doesn't notify the user when an admin resets their password. This is intentional — it prevents an attacker who has compromised an admin account from using the password-reset email as a reconnaissance channel.

### Workflow: Recover from a lost admin account

Your only admin left the org and didn't transfer credentials.

1. Get D1 access via wrangler (you'll need Cloudflare account access).
2. Promote a known-good user to admin:
   ```bash
   npx wrangler d1 execute osler-cloud --remote --command \
     "UPDATE users SET role = 'admin' WHERE username = '<recovery-username>';"
   ```
3. Have that user sign in at `/admin`.
4. Have them demote the old admin's account to `student` (don't delete it — you want the audit trail to remain queryable).

If you've also lost Cloudflare account access, you're in deeper trouble — that's outside Osler's scope.

### Workflow: Clean up after a departing editor

A content_admin is leaving the team.

1. Visit `/admin/users`, find them.
2. Change their role to "Student". They lose admin access on their next API call.
3. Their existing drafts remain owned by them. They can still see and edit those drafts as a content_admin — except they're no longer a content_admin. As a student, they can't see `/admin` at all.
4. If you want their drafts reassigned to someone else: this isn't a UI flow. Either leave the drafts as orphans (visible to admins only) or reassign via D1:
   ```sql
   UPDATE content_objects
   SET created_by = '<new-owner-id>'
   WHERE created_by = '<departing-user-id>' AND status = 'draft';
   ```
5. Don't delete the user — that would reassign their *published* content to whoever does the deletion, which may not be what you want. Demote instead.

### Workflow: Audit the audit log

A compliance officer wants to know "who did what, when".

1. Visit `/admin/audit`.
2. Filter by the action category of interest (e.g. "User deletions").
3. Paginate through the results, noting timestamps, actors, and targets.
4. For deeper analysis, export to CSV via D1:
   ```bash
   npx wrangler d1 execute osler-cloud --remote --command \
     "SELECT datetime(created_at/1000, 'unixepoch') as when_iso, \
             actor_username, action, target_id, detail \
      FROM admin_audit \
      WHERE created_at > strftime('%s','now','-30 days')*1000 \
      ORDER BY created_at DESC;" \
     --json > audit-30d.json
   ```
5. Convert the JSON to a spreadsheet (jq, csvkit, or paste into Excel) for the compliance officer.

---

## 13. Audit log reference

Every admin action that mutates state writes exactly one row to `admin_audit`. Read-only actions (listing users, viewing content, fetching stats) are **not** logged — that would be both noisy and privacy-invasive.

### Schema

| Column | Type | Description |
| --- | --- | --- |
| `id` | TEXT (UUID) | Primary key |
| `actor_id` | TEXT | The admin user's id (foreign key to `users.id`) |
| `actor_username` | TEXT NULL | Denormalized for readability after actor deletion |
| `actor_display_name` | TEXT NULL | Same |
| `action` | TEXT | One of the 11 action codes below |
| `target_id` | TEXT NULL | The id of the affected user or content object |
| `detail` | TEXT NULL | JSON blob with action-specific context |
| `created_at` | INTEGER | Unix milliseconds |

### Action codes and detail payloads

#### User actions

| Action | Target | Detail |
| --- | --- | --- |
| `change_role` | user id | `{ "from": "student", "to": "content_admin" }` |
| `delete_user` | user id | `{ "username": "jane", "displayName": "Jane Doe", "contentReassignedTo": "<admin-id>" }` |
| `reset_password` | user id | (none — no detail, intentionally) |
| `revoke_sessions` | user id | (none) |

#### Content actions

| Action | Target | Detail |
| --- | --- | --- |
| `create_content` | content id | `{ "contentType": "library", "title": "Cardiology 101", "language": "en" }` |
| `submit_content` | content id | (none) |
| `approve` | content id | (none) |
| `reject` | content id | `{ "reason": "Question 3 has no correct answer" }` |
| `publish_direct` | content id | (none) |
| `unpublish` | content id | (none) |
| `delete_content` | content id | `{ "title": "Old Quiz v0" }` |

### Action badge colours (in the UI)

```
change_role      primary   (blue)
delete_user      destructive (red)
reset_password   warning   (amber)
revoke_sessions  warning   (amber)

create_content   muted     (grey)
submit_content   warning   (amber)
approve          success   (green)
reject           destructive (red)
publish_direct   success   (green)
unpublish        muted     (grey)
delete_content   destructive (red)
```

The colour language is consistent: destructive actions are red, approval/publication are green, pending-state actions are amber, neutral actions are grey.

### Retention and pruning

| Aspect | Value |
| --- | --- |
| Retention | 1 year from `created_at` |
| Pruning | Hourly cron (`0 * * * *`) runs `DELETE FROM admin_audit WHERE created_at < ?` |
| Pruning granularity | ~1 hour past the 1-year mark |
| Manual export | `npx wrangler d1 execute osler-cloud --remote --command "SELECT * FROM admin_audit;" --json` |

The audit log is append-only from the application's perspective — no admin endpoint can modify or delete individual entries. The only deletion path is the age-based cron sweep.

---

## 14. D1 SQL cheatsheet for operators

For tasks the UI doesn't expose, or for batch operations, go directly to D1. **Always run SELECT first to verify the target row before any UPDATE or DELETE.**

### Connect

```bash
cd cloudflare/worker
# Remote (production)
npx wrangler d1 execute osler-cloud --remote --command "SELECT COUNT(*) FROM users;"
# Local (dev)
npx wrangler d1 execute osler-cloud --local --command "SELECT COUNT(*) FROM users;"
```

### Promote the first admin (bootstrap)

```sql
SELECT id, username, role FROM users WHERE username = '<your-username>';
UPDATE users SET role = 'admin' WHERE username = '<your-username>';
```

### Promote many users at once

```sql
UPDATE users
SET role = 'content_admin'
WHERE username IN ('alice', 'bob', 'carol', 'dave');
```

> **Note:** Direct SQL updates bypass the audit log. If you need an audit trail for batch promotions, do them one-by-one via the UI, or insert audit rows manually:
>
> ```sql
> INSERT INTO admin_audit (id, actor_id, actor_username, actor_display_name, action, target_id, detail, created_at)
> VALUES (
>   lower(hex(randomblob(16))),
>   '<your-admin-id>',
>   '<your-username>',
>   '<your-displayname>',
>   'change_role',
>   '<target-user-id>',
>   '{"from":"student","to":"content_admin"}',
>   unixepoch() * 1000
> );
> ```

### Inspect users

```sql
-- Recent signups
SELECT id, username, display_name, email, role, created_at
FROM users
ORDER BY created_at DESC
LIMIT 20;

-- Users by role
SELECT role, COUNT(*) FROM users GROUP BY role;

-- Find a user by email
SELECT id, username, role FROM users WHERE email = 'jane@example.com';
```

### Inspect sessions

```sql
-- Active sessions for a user
SELECT id, created_at, expires_at, revoked_at
FROM sessions
WHERE user_id = '<user-id>'
  AND revoked_at IS NULL
  AND expires_at > unixepoch() * 1000;

-- Total active sessions
SELECT COUNT(*) FROM sessions
WHERE revoked_at IS NULL AND expires_at > unixepoch() * 1000;
```

### Revoke all sessions for a user (manual)

```sql
UPDATE sessions
SET revoked_at = unixepoch() * 1000
WHERE user_id = '<user-id>' AND revoked_at IS NULL;
```

### Inspect content

```sql
-- Content by status
SELECT status, COUNT(*) FROM content_objects GROUP BY status;

-- Pending submissions
SELECT id, title, content_type, creator_username, submitted_at
FROM content_objects
WHERE status = 'pending'
ORDER BY submitted_at DESC;

-- Content by an author
SELECT id, title, status, updated_at
FROM content_objects
WHERE created_by = '<user-id>'
ORDER BY updated_at DESC;
```

### Reassign content ownership

```sql
-- Find the new owner's id
SELECT id FROM users WHERE username = '<new-owner>';

-- Reassign
UPDATE content_objects
SET created_by = '<new-owner-id>'
WHERE created_by = '<old-owner-id>';
```

### Force a content state change (emergency)

If the UI is broken and you need to manually flip a content's state:

```sql
-- Force-publish (you also need to copy pending → published in R2!)
UPDATE content_objects
SET status = 'published',
    reviewed_by = '<your-admin-id>',
    reviewed_at = unixepoch() * 1000,
    rejection_reason = NULL
WHERE id = '<content-id>';
```

> **Warning:** D1 status changes don't move R2 objects. If you flip `pending` → `published` via SQL, students will see a 404 because `<base>/published.json` doesn't exist. Use this only for recovery scenarios where you also manually copy the R2 object.

### Inspect the audit log

```sql
-- Last 50 actions
SELECT datetime(created_at/1000, 'unixepoch') as when_iso,
       actor_username, action, target_id, detail
FROM admin_audit
ORDER BY created_at DESC
LIMIT 50;

-- Actions by a specific admin
SELECT datetime(created_at/1000, 'unixepoch') as when_iso,
       action, target_id, detail
FROM admin_audit
WHERE actor_username = '<admin-username>'
ORDER BY created_at DESC;

-- All deletions in the last 30 days
SELECT datetime(created_at/1000, 'unixepoch') as when_iso,
       actor_username, action, target_id, detail
FROM admin_audit
WHERE action IN ('delete_user', 'delete_content')
  AND created_at > unixepoch('now', '-30 days') * 1000
ORDER BY created_at DESC;
```

### Export the audit log to JSON

```bash
npx wrangler d1 execute osler-cloud --remote --command \
  "SELECT * FROM admin_audit ORDER BY created_at DESC;" \
  --json > audit-export.json
```

### R2 inspection

```bash
# List all content objects in R2
npx wrangler r2 object list osler-content --remote

# Fetch a specific content body
npx wrangler r2 object get osler-content/content/library/abc123/published.json /tmp/out.json

# (Optional) Remove an orphaned R2 object
npx wrangler r2 object delete osler-content/content/library/abc123/draft.json
```

---

## 15. Troubleshooting

### "Access Denied" page at `/admin`

You signed in with valid credentials but see the red shield-off screen.

| Cause | Fix |
| --- | --- |
| Your account has role `student` | Ask an admin to promote you, or run the bootstrap SQL in [§4](#4-booting-your-first-admin). |
| Your account was just demoted from `admin` | The page you were already viewing is still rendered; refresh or navigate to trigger the role re-check. |
| You're trying to reach `/admin/dashboard` as a `content_admin` | That page is admin-only. The shell should redirect you to `/admin/content`. If it doesn't, navigate there manually. |
| Cloudflare Access let you through but you didn't sign in with Osler creds | Sign out (top-right) and sign back in with your Osler account. |

### Cloudflare Access asks for authentication before `/admin`

That is the optional outer door doing its job — Access is configured in front of this domain, so it authenticates you before Osler loads. It is not an Osler error, and Osler never requires it.

| Cause | Fix |
| --- | --- |
| You expected no Access prompt | Remove or narrow the Access application for this domain; Osler's own session and role check still gate `/admin`. |
| You're hitting the app via a domain that isn't in the Access policy | Add your domain to the Access application, or access via the canonical domain. |
| You want the outer door and don't have it | Follow [§3 in `hosting.md`](./hosting.md#step-4-recommended-put-the-admin-panel-behind-cloudflare-access) to set it up. |

### Lost admin access (no admin can sign in)

Recovery requires D1 access via Cloudflare.

1. Sign in to the Cloudflare dashboard.
2. Open the D1 console for `osler-cloud`.
3. Promote a known-good user:
   ```sql
   UPDATE users SET role = 'admin' WHERE username = '<recovery-username>';
   ```
4. Have that user sign in at `/admin`.
5. Once in, demote any compromised admin accounts and rotate `JWT_SECRET` (which invalidates *all* sessions — see [`security.md`](./security.md)).

### Forgot my own admin password

You can't reset your own password from the admin UI — there's no "I forgot" link there. Use the main app's password-reset flow:

1. Visit `https://app.example.com/` (the main app, not `/admin`).
2. Use the "Forgot password" link. A reset email is sent (requires `RESEND_API_KEY` configured — see [`environment.md`](./environment.md)).
3. Reset via the email link.
4. Sign back in at `/admin`.

If email reset isn't configured, another admin can reset your password from the Users page.

### Accidental user deletion

Once a user is deleted, the row is gone. But:

- Their **content** wasn't deleted — it was reassigned to the admin who performed the deletion. Check the audit log entry for `delete_user` to find the `contentReassignedTo` field.
- Their **local device data** (IndexedDB) is untouched. If they re-register with the same username (or you re-create it via D1), they get a fresh empty account — their old progress isn't restored.

If you need to undo a deletion, you can't — but you can:

1. Create a new user with the same username (the user would need to register again, or you insert a row directly into D1 with a known password hash).
2. Reassign the previously-reassigned content back to them via SQL (see [§13](#13-d1-sql-cheatsheet-for-operators)).

### Accidental content deletion

Content deletion removes both the D1 row and all R2 objects under `<r2_key_base>/`. There is no undo. Recovery options:

- **D1 backup restore**: if you take periodic table-by-table backups (the Instance Generator's), you can restore the `content_objects` row from one. The R2 objects are also gone, so you'd need an R2 backup too.
- **Recreate from source**: if the author still has the JSON (in their notes, a git repo, etc.), create new content and paste the body in.

This is why the deletion confirmation dialog has the wording it does — *"All versions (draft, pending, published) will be removed."* Take it seriously.

### Content stuck in `pending` forever

A submission is in the queue, you click Approve, but nothing happens (toast says "Approve failed").

| Cause | Fix |
| --- | --- |
| R2 write failed (transient) | Retry the approve button. R2 is usually consistent within seconds. |
| R2 binding misconfigured | Check the Worker has a `CONTENT` R2 binding in `wrangler.toml`. Redeploy if missing. |
| `pending.json` is missing in R2 | Someone deleted it out-of-band. Reconstruct by saving a fresh draft and resubmitting. |
| Session expired mid-click | Sign back in; the pending item is still in the queue. |

### Pending count badge is wrong

The sidebar badge polls `/v1/admin/content/pending` once on shell mount. If you approve items in another tab, the badge in the original tab won't update. Refresh the page to re-fetch.

### Audit log entry shows "Unknown actor"

The actor's user account was deleted. The audit row itself is preserved (it has `actor_id` as a foreign key but the FK isn't enforced — D1 doesn't enforce FKs by default). The display falls back to "Unknown actor" because `actor_username` and `actor_display_name` are denormalized at write time, so they should normally be present. If they're null, the entry was written by an older code path before denormalization was added.

To find the actor's id:

```sql
SELECT actor_id, action, target_id, detail
FROM admin_audit
WHERE actor_username IS NULL
  AND created_at > unixepoch('now', '-30 days') * 1000;
```

### R2 not configured

The Content page shows an amber alert: "Content storage is not configured."

Fix: add the `CONTENT` R2 binding to `wrangler.toml`:

```toml
[[r2_buckets]]
binding = "CONTENT"
bucket_name = "osler-content"
```

Redeploy the Worker (`npm run deploy`). The Content page will work after the binding is live.

### Admin tab is stuck on a loading spinner

The shell shows a spinner while `adminApi.me()` is in flight. If it never resolves:

1. Check the Worker is up: `curl https://<worker-domain>/v1/health`.
2. Check the browser console for a CORS error — the domain you're visiting may not be in the Worker's allowed set (`ALLOWED_ORIGIN`, plus any `worker.origins` in the instance config).
3. Check `sessionStorage` for a stale token — clear it and sign in again.
4. Check the Worker logs (`cd cloudflare/worker && npm run tail`).

If the spinner is the **full-screen "Admin needs the Cloud Worker"** card rather than a bare spinner, the layout could not reach the Worker at all. It offers **Try again** and **Back to the app** — use them instead of reloading.

### "Couldn't load this page" in a content editor or the review diff

Every admin fetch that fails now renders a retryable failure state instead of a blank page, with the underlying error text underneath the message. **Try again** re-runs the same request; **Back to dashboard** (or **Back to review queue**, on the diff) leaves without losing your place.

Common causes:

- The content id in the URL no longer exists — someone deleted it while the tab was open.
- The session expired mid-fetch. Sign in again, then retry.
- The Worker rejected the request. The error text names the status.

A full-page crash inside the admin tree is caught by the admin error boundary, which shows the same shape plus a digest code — quote that digest in a bug report, since the bundle is minified and the digest is the only handle support has on the stack.

### "Access Denied" right after signing in as a content_admin

Check Settings → Behavior → **Landing page**. The picker only offers pages your role can open, so if this happens the saved value predates that rule (or was set on a different account). Clear it to **Content**; from then on sign-in lands there directly.

### "Cloud features are disabled" error

The admin API throws `AdminApiError(503, "Cloud features are disabled")` when `cloud.enabled = false` in `osler.config.json`. The admin panel requires the cloud backend; without it, there are no users to manage, no content to edit, nothing.

Fix: set `cloud.enabled = true` and `cloud.apiUrl = "<your-worker-url>"` in `public/osler.config.json`, then redeploy the frontend.

### Token works in main app but not in `/admin`

The admin panel uses the same Osler session as the main app, but the Worker enforces role checks on `/v1/admin/*` endpoints. If your role is `student`, `/v1/admin/me` returns 403 and the shell shows the login prompt's "Access Denied" message. Promote your account to `admin` or `content_admin` (see [§4](#4-booting-your-first-admin)).

---

## 16. Best practices

### Least privilege

- Promote users to `content_admin` first. Only upgrade to `admin` when they genuinely need user-management or audit-log access.
- Demote departing editors to `student` rather than deleting them. Their audit trail and content ownership remain queryable.
- Avoid granting `admin` to more than 3-5 people per instance. Each admin is a potential attack surface.

### Operational hygiene

- **Take a D1 backup weekly.** Use the Instance Generator's backup: it exports table by table into `.osler-admin/d1-backups/` and records each file's sha256. Keep at least 4 weeks. Do not use `wrangler d1 export <db> --output=backup.sql`: this schema contains an FTS5 virtual table (`content_fts`), and a whole-database export refuses to run at all. The procedure and its rehearsal are in `docs/instance-backup-and-restore.md`.
- **Take an R2 inventory monthly.** List all objects; verify the count matches `SELECT COUNT(*) FROM content_objects * 3` (draft + pending + published slots).
- **Review the audit log weekly.** Filter by `delete_user`, `delete_content`, `reset_password` — the high-impact actions. Investigate anything unexpected.
- **Rotate `JWT_SECRET` annually** (or immediately on any suspected compromise). This invalidates every session everywhere.

### Content hygiene

- Encourage contributors to submit for review rather than asking admins to publish directly. The review queue creates an audit trail and a second pair of eyes.
- Use clear, descriptive titles. The browser doesn't show content_type as a search filter — titles are how you find things.
- **Split anything over 20 items into blocks** before publishing. The Blocks panel does it in one click and derives the blocks from your existing chapters, so hand-authored topic grouping survives. Students filter a session by block, so an unblocked 300-question bank is a single unusable sitting.
- **Use Duplicate and Paste rather than retyping variants.** Duplicated items get fresh ids, so editing one never silently rewrites its source — which is the failure mode you cannot see until a student reports the wrong question twice.
- Delete unused drafts. They clutter the Drafts tab and consume (tiny amounts of) R2 storage.
- Don't unpublish content as a soft-delete. Either leave it published or delete it outright. Unpublished-but-not-deleted content confuses future admins.

### Security hygiene

- **Consider** Cloudflare Access in front of `/admin` in production. It is optional — Osler's session and per-request role check are the enforced gate — but as an outer door it means a stolen session token alone cannot reach the panel.
- Don't share admin accounts. Each admin signs in with their own Osler identity; the audit log attributes every action to a specific person.
- If you suspect an admin's session was observed (screen share, shoulder surf), have them sign out, then sign back in on a clean device, then visit the Users page and revoke their other sessions.
- Treat `JWT_SECRET` like a root password. Anyone with it can forge any session, including admin sessions. Store it in `wrangler secret`, never in `wrangler.toml` or git.

### Communication

- When you change a user's role, tell them — both the fact and the implication (what they can now do, what they can no longer do).
- When you reset a password, deliver the new password out-of-band (in person, via phone, via your school's official messaging). Never via the same channel the user used to request it.
- When you reject a submission, write a constructive reason. "Bad" is not a reason. "Question 3's correct answer is B, not A — please re-check the source" is.
- When you delete content, tell the author before you do it. They may have a local copy and won't be surprised.

### What not to do

- **Don't** insert fake audit rows to cover up an action. The schema is append-only from the application; if you insert via SQL, timestamps will mismatch cron-pruned neighbours and the forgery will be obvious.
- **Don't** manually flip content status in D1 as a shortcut. The R2 state will diverge from the D1 state and students will see 404s.
- **Don't** grant `admin` to "test" accounts. Even if you intend to demote them later, you'll forget.
- **Don't** copy R2 objects between content ids by hand. The `r2_key_base` is the source of truth; if you copy `published.json` to a different base, the app won't find it.
- **Don't** leave the admin tab open on a shared computer. Sign out when you walk away. `sessionStorage` survives page refreshes.

---

## 17. The other twelve pages

Sections 6–10 cover the five pages an admin lives in. These twelve are the rest of
the panel: what each is for, what you actually do on it, and the one action on it
that is hard or impossible to undo. Each was written from the screen and the
handlers behind it.

### Access — `/admin/access`

**What it is for.** Running invite-only mode. The mode itself is a config value
(`worker.access.mode`), not a switch on this page, because turning it on changes
who can join the instance. What lives here is everything around it: the keys, the
queue of people asking for one, and the dry run that says what the mode would mean.

**What you do.**

- Read the summary: the mode, how many invites are still usable, how many requests
  are pending, and how many existing accounts the gate does not touch (it applies to
  new registrations only).
- **Mint an invite**: cohort (default `default`), uses (1–500), expiry in days
  (optional), and a note for yourself. The code is shown **once** and cannot be
  recovered — the server keeps only its hash and the last four characters.
- **Revoke** an invite that should stop working.
- Work the request queue: **Approve** mints a single-use invite in the default
  cohort and shows its code once, so you can paste it into the reply you are already
  writing; **Deny** closes the request. Nothing is emailed from here, because a
  private instance may have no relay at all.
- Toggle between pending-only and the decided history.

**The dangerous one.** Approving is minting a real key: anyone holding that code can
create an account. Revoking is immediate and cannot be undone — the holder's code
simply stops working. Both are in the audit log as `approve_access_request`,
`deny_access_request`, `create_invite` and `revoke_invite`.

### Analytics — `/admin/analytics`

**What it is for.** What people did, how the platform behaved, and how students are
doing — three themes rather than one long page. Each theme loads only its own
endpoints on first visit and keeps them cached, so switching back is instant.

**What you do.** Pick a theme and read:

- **Usage** — traffic and events over the range, top pages, the error list, live
  visitors.
- **Performance** — web vitals, API timings, the Cloudflare quota panel (live when
  `CF_ANALYTICS_TOKEN` and `CF_ACCOUNT_ID` are set, estimated otherwise), and the
  safety-throttle rows.
- **Progress** — content engagement, question stats, question quality (per item
  difficulty, discrimination, distractors and the problem rule already applied), and
  AI usage and spend.

The range filter at the top applies to the panels that take one.

**The dangerous one.** None: the page is read-only. The cost to watch is quota —
every panel is a read against D1 or Analytics Engine, which is why *Load sections
automatically* in Settings is off by default on tight plans.

### Question flags — `/admin/question-flags`

**What it is for.** Questions almost nobody answers correctly — the classic
sign of a wrong answer key or an ambiguous stem. The Worker flags them
automatically from the aggregates it already keeps: tutor/study results and
exam results are judged **separately** and never pooled, and each flag belongs
to the pack's (or exam's) cohort and semester, so scoped staff only ever see
their own batches.

**The rule.** A question is flagged when at least the minimum number of
students **answered** it (default 30; skips do not count), fewer than the
threshold answered correctly (default 10%), and the Wilson 95% interval for
the correct rate stays below 25% — under four-option guessing chance, so it
is not small-sample noise. A naturally hard question is **not** flagged when
it still discriminates (point-biserial ≥ 0.2), at least 25% of the top band
answers it correctly, and no wrong choice beats the key among top students.
Negative discrimination, a distractor beating the key, or top students
failing too raise the severity. Exam aggregates carry no option matrix, so
exam flags rest on the rate, the minimum and the interval alone (written
partial credit counts fractionally).

**What you do.** Work the *Needs review* tab: read the stats and the answer
distribution, jump into the editor with **Edit question** (the same
resolution the ticket dialog uses), then **Confirm real problem**, **Mark
fixed**, or **False positive — hide**, with a note saying what you checked.
A false positive is permanent: it never returns on its own, even if the
statistics change, and can only be reopened manually from the *Hidden* tab.
A fixed flag reopens only after a fresh minimum-sized sample still crosses
the line. **Recompute now** re-checks history (bounded, admin-clicked);
day-to-day flagging is incremental — tutor ingest and exam grading
re-evaluate only the questions they just touched, with no cron and no table
scans.

**Settings and alerts.** Threshold, minimum attempts and the instance
on/off switch are instance-admin settings on the same page. Turning the
switch off stops computation and notifications immediately, with no
redeploy — the free-tier escape hatch; existing flags stay listed. A newly
created (or reopened) flag sends one aggregated admin push per scope inside
a 15-minute rate window, deduplicated per question and status transition,
through the *Suspicious questions* toggle in Settings → Notifications
(default on; content staff in scope receive it too).

**The dangerous one.** Hiding a real problem as a false positive buries it
until someone reopens it by hand — that permanence is deliberate (it means
"checked against the source"), so use the note. Raising the threshold or
lowering the minimum flags more questions, including merely hard ones the
discrimination guard cannot clear without option data.

### Social Cards — `/admin/cards`

**What it is for.** Designing a post for a platform and exporting it as a PNG,
without leaving the panel.

**What you do.** Pick a template (square, slide, story or link), write the copy
(title, accent line, supporting line), choose a published pack to fill the device
frames — the studio shows the pack's question count and applies it in one click —
and export. The preview is the painter, so the downloaded PNG is what you saw.

**The dangerous one.** None. The file is written into your own browser, and the
studio only reads the published content index (titles and counts, never pack
bodies).

### Curriculum — `/admin/curriculum`

**What it is for.** Editing the curriculum document — the courses, their folders and
lectures, the to-dos a lecture pre-seeds, and the quick links to Osler content.
Students import a lecture as a tracker card, which is why the name becomes the card
title and the subject and date carry over.

**What you do.** Add a course or folder, add a lecture (name, subject, optional due
date), reorder with the up/down controls, filter the tree, attach Osler content with
**From Osler**, edit or delete a lecture, delete a folder. Saving writes the whole
document to `_osler.curriculum.json` in R2 through `PUT /v1/admin/curriculum`, which
replaces it and stamps `updatedAt` and `updatedBy`.

**The dangerous one.** Deleting a folder does not delete its lectures — they move up
into the parent. Deleting a lecture only stops **future** imports: students who
already imported it keep their cards, so the deletion is not a way to take work back.
There is no per-change undo; the previous document is only recoverable from a backup.

### Email — `/admin/email`

**What it is for.** Transactional email: which provider is in use, whether the relay
is healthy, what has been sent, and a test send.

**What you do.** Read the provider row — Cloudflare Email Sending, a Gmail relay over
a service binding, a Gmail relay over a URL, or Resend — and whether it is
configured and healthy. Send a test (leave the address blank to send it to your own
account). Page through the delivery log.

**The dangerous one.** Nothing here is destructive; the one thing to be careful with
is the test send, which goes to a real inbox. The log records recipients, subjects
and delivery outcomes only — never message bodies or the links in them.

### Exams — `/admin/exams`

**What it is for.** Scheduled, proctored exams: the schedule, the attempts, the
written answers waiting for a human, and the grades once they are released. It needs
the dedicated `EXAMS_DB` binding; without it the page says so and points at
`npm run cloudflare:init` instead of pretending to work.

**What you do.**

- **New exam**, around an existing exam-type pack (create the pack in Content first,
  type `exam`). The dialog sets the attempt policy (one attempt, or up to N — blank means
  unlimited), the window (opens and closes), the duration in minutes (1–600), the
  pass mark, whether questions and answer choices shuffle, what students see after
  release, when grades release (manually, or automatically at a time you set), and
  whether students with a verified address get a "results are out" email.
- Organise exams into folders.
- Work the **grading queue**: every submitted attempt with written answers, gradable
  inline with a score and feedback. Bulk grading goes through **Import grades** with
  the CSV the queue exports.
- Open **Scores** for one exam: who tried, per-question analytics, one attempt in
  full with the answer key, and the per-exam CSV. **Gradebook CSV** exports every
  exam at once.

**The dangerous one.** Closing an exam stops new attempts but lets in-flight ones
finish; deleting an exam removes it **and every attempt** with it, and that is not
reversible. Converting an exam back into a normal pack rewrites the pack, flips its
content type and publishes it into the student QBank — a publish, with everything a
publish means.

### Export — `/admin/export`

**What it is for.** Turning a selection of questions into something printable or
spreadsheet-shaped: a PDF booklet or a CSV, from the same selection.

**What you do.** Pick the sources (published packs or drafts, grouped by category,
searchable), narrow them with the clinical tag filter, then set the document's shape
— cover, contents, answer key and where it goes, columns, page size, font, language,
and how questions are grouped — plus the branding (a cover logo up to 2 MB as PNG or
JPEG, a footer note, a collaboration line). Then **Generate PDF** or **Download
spreadsheet**. The selection and the tag filter are shared by both formats, so you
narrow the content once.

**The dangerous one.** None for the instance — the file lands in your own browser.
The one to check before sharing a booklet is the **answer key** option: a booklet
with it in is a different document from one without, and the two look alike until
someone turns the page.

### Health — on the Dashboard

**What it is for.** A diagnosis, not a status page: what a running instance can say
about itself in one call, with each row naming the dependency rather than saying
"unhealthy". It is a section of the Dashboard rather than a tab of its own; the
old `/admin/health` address redirects to it.

**What you do.** Read the build id, the database row (users and invites, or
*unavailable* when the count could not be read), the content storage row (answering,
bound but refusing, or not bound), the exams database row (in step with its
migrations, or each missing table and column named with the migration that
supplies it), and the server clock against your device's. **Check again** re-runs
it. Like the other Dashboard sections it loads on request on a free instance, so
an idle visit costs the database nothing.

**The dangerous one.** None. The section is read-only on purpose: nothing on it
changes the instance, and it is never cached, because the point of asking is to
see the instance as it is now.

### Notifications — `/admin/notifications`

**What it is for.** Broadcasting an announcement to every user, and choosing whether
new published packs announce themselves.

**What you do.** Compose a title and a message (Arabic title and message are optional, and the
history shows them beside the English when present), optionally name a target
user, and **Publish** — it appears in every student's notification centre
immediately. The history below lists what was published, and each row can be deleted.
The **New-content alerts** toggle decides whether publishing a pack notifies users
with a link to it, or publishes silently.

**The dangerous one.** Publishing is instant and cannot be recalled; deleting an
announcement is the only way back, and it removes it for everyone. A *targeted*
announcement is filtered on the device, but the file itself is public — never put
private or sensitive content in one. For a private message, reply in the person's
support ticket instead.

### Pipeline — `/admin/pipeline`

**What it is for.** The safe publish loop: look before publishing, publish, and be
able to take it back.

**What you do.**

1. **Dry run** — reads what is staged, compares it with what is published, validates
   the packs, and reports what a publish would change, what it would refuse and why,
   and how many files it would move. If the subrequest budget stopped the run short,
   the screen says so; run it again for the rest.
2. **Publish N** — sends the publishable files. The result says how many landed,
   how many failed or were skipped (each named), and how many are still staged,
   because a free instance moves a batch at a time. If the content index could
   not be rebuilt after the files moved, the result says so (`manifestStale`)
   instead of reading as a clean publish.
3. **Recent batches** — every publish records what it changed, so each row can be
   **Undone**.

**The dangerous one.** Publish is the moment content reaches students. The undo is
real but conservative: it restores what the batch overwrote, removes what it created,
and **leaves alone** any file another admin has published since — reported as a
conflict rather than reverted. If the manifest rebuild failed after an undo, the row
says `manifestStale`: the files are back, the tree needs a retry.

### Settings — `/admin/settings`

**What it is for.** The panel's own preferences, stored in this browser. This is not
the instance configuration — site identity, engines and themes live in the config file
and the Content screen.

**What you do.** Set appearance and language, the AI section, and the behaviour knobs:
the default landing page, the page size for Users, Support Tickets and Audit Log,
whether deferred pages load their data automatically, whether drafts auto-save,
whether advanced metadata (file paths, internal ids, audit timestamps) is shown in
editors, and reduced motion. **About** shows the account, its role, the version and
where storage lives.

**The dangerous one.** **Reset to defaults** discards every admin panel preference in
this browser, with no undo. It changes nothing for students — but it also does not
touch the instance config, so do not reach for it expecting to reset the site.

### Support Tickets — `/admin/tickets`

**What it is for.** Triage: what students are reporting, with enough context to fix it
where it broke.

**What you do.** Filter (the default is active: open plus in progress), open a ticket
and read the reported card or question next to the student's message. Jump to the
source — **Edit this question**, **Edit this card**, **Open this article** — fix it,
then reply (the reply is mirrored into the student's support thread) and set the
status. Updates are version-guarded, so a second admin saving over you gets a refusal
rather than a silent overwrite.

**The dangerous one.** **Delete** removes the ticket and its reply permanently, and it
is offered only for resolved tickets. Everything else on the page is reversible.

---

## Appendix: Quick reference

### All admin API endpoints

| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| GET | `/v1/admin/me` | any | Returns identity + capabilities |
| GET | `/v1/admin/stats` | admin | Dashboard counters |
| GET | `/v1/admin/users?page=…&q=…` | admin | Paginated user list (25/page) |
| GET | `/v1/admin/users/:id` | admin | User detail with sessions + content |
| PATCH | `/v1/admin/users/:id` | admin | Change role / display name |
| POST | `/v1/admin/users/:id/reset-password` | admin | Reset password (revokes sessions) |
| PATCH | `/v1/admin/users/:id/email-verification` | admin | Manually flip email verification (enables Google linking) |
| DELETE | `/v1/admin/users/:id` | admin | Delete user (cannot be self) |
| GET | `/v1/admin/users/:id/sessions` | admin | List user's sessions |
| DELETE | `/v1/admin/users/:id/sessions` | admin | Revoke all user's sessions |
| GET | `/v1/admin/content?status=…&q=…` | admin, content_admin | List content by status |
| GET | `/v1/admin/content/:id` | admin, content_admin | Get content (with body) |
| POST | `/v1/admin/content` | admin, content_admin | Create new content |
| PUT | `/v1/admin/content/:id/draft` | admin, content_admin | Save draft body |
| POST | `/v1/admin/content/:id/submit` | admin, content_admin | Submit for review |
| POST | `/v1/admin/content/:id/publish` | admin | Publish directly |
| POST | `/v1/admin/content/:id/unpublish` | admin | Revert published → draft |
| DELETE | `/v1/admin/content/:id` | admin (any), content_admin (own) | Delete content |
| GET | `/v1/admin/content/pending` | admin | Review queue |
| GET | `/v1/admin/content/:id/diff` | admin | Pending vs. published diff |
| POST | `/v1/admin/content/:id/approve` | admin | Approve pending |
| POST | `/v1/admin/content/:id/reject` | admin | Reject pending (with reason) |
| GET | `/v1/admin/audit?page=…&action=…&limit=…` | admin | Audit log (50/page, `limit` 1–100) |
| GET | `/v1/admin/users?page=…&q=…&limit=…` | admin | Users (25/page, `limit` 1–100) |
| GET | `/v1/admin/tickets?page=…&status=…&limit=…` | admin | Support tickets (25/page, `limit` 1–100) |

The three paginated list endpoints all accept `?limit=` and clamp it to 1–100. The admin panel sends the value from Settings → Behavior → Page size; the defaults above apply when it's absent, so existing links and scripts are unaffected.

### All admin routes (Next.js)

| Route | Component | Guard |
| --- | --- | --- |
| `/admin` | `AdminHomeRedirect` | redirects to the saved landing page, falling back to `/admin/content` when a `content_admin` can't open the saved one |
| `/admin/dashboard` | `StatsOverview` + `ContentInventory` | `requireSuperAdmin` |
| `/admin/content` | `ContentStudio` (and `ContentEditor` at `?id=`) | (any admin role) |
| `/admin/content/raw` | `ContentEditor` in raw mode (at `?key=`) | (any admin role) |
| `/admin/review` | `ReviewQueue` | `requireSuperAdmin` |
| `/admin/review?id=` | `ContentDiff` | `requireSuperAdmin` |
| `/admin/tickets` | `SupportTicketsTable` | `requireSuperAdmin` |
| `/admin/notifications` | `NotificationsAdmin` | `requireSuperAdmin` |
| `/admin/users` | `UsersTable` (and `UserDetailView` at `?id=`) | `requireSuperAdmin` |
| `/admin/analytics` | `AnalyticsDashboard` | `requireSuperAdmin` |
| `/admin/audit` | `AuditLogTable` | `requireSuperAdmin` |
| `/admin/email` | `EmailAdmin` | (any admin role) |
| `/admin/settings` | 7 sections (appearance, language, AI, API tokens, behavior, about, danger) | (any admin role) |
| `/admin/mcp-authorize` | MCP OAuth consent card | (any admin role, renders without the shell) |

`/admin/content/raw` and `/admin/mcp-authorize` are deliberately absent from the sidebar — they're deep links from the support-ticket panel and from the MCP OAuth flow respectively.

### Admin settings that actually take effect

| Setting | Effect |
| --- | --- |
| Default landing page | Where sign-in lands. The picker only offers pages your role can open. |
| Page size | Rows per page in **Users**, **Support Tickets** and **Audit Log**. Sent as `?limit=`; the Worker clamps it to 100. Changing it mid-session returns you to page 1. |
| Auto-save drafts | Debounced draft saves in the content editor. Off means only the explicit **Save draft** writes. |
| Show advanced fields | Reveals extra metadata fields in the editor. |
| Reduced motion | Disables every animation in the admin panel — framer-motion and CSS alike. |
| Collapse sidebar | Desktop sidebar collapsed state. |

### All audit actions

```
User actions:    change_role, delete_user, reset_password, revoke_sessions
Content actions: create_content, submit_content, approve, reject,
                 publish_direct, unpublish, delete_content
```

Each renders as a translated label in the log and in the filter dropdown, keeping the stored enum as a fallback for actions a newer Worker introduces.

### Key file paths in the repo

| Path | Purpose |
| --- | --- |
| `src/app/admin/layout.tsx` | Client component: cloud-enabled gate, then renders the shell |
| `src/app/admin/loading.tsx` | Streaming fallback for admin routes |
| `src/app/admin/error.tsx` | Route-level error boundary for the whole admin tree |
| `src/app/admin/*/page.tsx` | One per route, wraps a content component in `AdminPageFrame` + guard |
| `src/components/osler/admin/admin-shell.tsx` | Top bar, sidebar, theme, sign-out, session restore |
| `src/components/osler/admin/admin-api.ts` | The `adminApi` client + all TypeScript types |
| `src/components/osler/admin/admin-route-guard.tsx` | Client-side `requireSuperAdmin` check |
| `src/components/osler/admin/admin-settings-context.tsx` | Persisted admin preferences (localStorage) |
| `src/components/osler/admin/load-failed-state.tsx` | The shared retryable failure state |
| `src/components/osler/admin/users-table.tsx` | Users page UI |
| `src/components/osler/admin/content-studio/` | Three-column content studio (rail, explorer, detail) |
| `src/components/osler/admin/content-editor.tsx` | Content editor shell: modes, metadata, autosave, save/submit/publish |
| `src/components/osler/admin/editors/structured/shared.tsx` | `ItemRow`, `CompactRow`, `ListToolbar`, collapse state, field primitives |
| `src/components/osler/admin/editors/item-clipboard.ts` | Copy / duplicate / paste envelope + id re-stamping |
| `src/components/osler/admin/editors/blocks.ts` | Block (20-item chapter) derivation |
| `src/components/osler/admin/editors/blocks-panel.tsx` | The Blocks UI |
| `src/components/osler/admin/content-diff.tsx` | Diff view for review |
| `src/components/osler/admin/review-queue.tsx` | Review queue list UI |
| `src/components/osler/admin/stats-overview.tsx` | Dashboard tiles |
| `src/components/osler/admin/audit-log-table.tsx` | Audit log table + filter |
| `src/components/osler/login-screen.tsx` | The Osler credential sign-in form the shell renders when signed out |
| `src/lib/osler/i18n/en.ts` | English strings (search `"admin."` for the admin namespace) |
| `cloudflare/worker/src/index.ts` | The backend that serves `/v1/admin/*` |
| `cloudflare/worker/migrations/0001_schema.sql` | Schema for `content_objects` + `admin_audit` (consolidated single-file baseline) |

---

*This guide describes the admin panel as of the current `dev` branch. If you find a discrepancy between this document and the actual UI, trust the UI — and please open a PR to fix the doc.*
