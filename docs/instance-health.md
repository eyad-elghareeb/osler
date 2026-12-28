# Checking a live instance

Two endpoints answer "is this instance healthy", and they answer different
questions. Use the right one before you go looking for a bug.

| | `GET /v1/health` | `GET /v1/admin/health` |
|---|---|---|
| Who can call it | anyone, signed in or not | an admin session |
| Cached | 60 seconds | never |
| Answers | is the Worker reachable, are Google and Turnstile on | which dependency is down, and how much data D1 holds |

## The public one

```json
{ "ok": true, "googleEnabled": true, "turnstileEnabled": false }
```

A browser that has not signed in calls this to decide whether to show the
Google button. It says nothing about the database or the content bucket.

## The admin one, in the panel

The **Health** section of **Admin → Dashboard** shows the same answer without a
terminal: build id, D1 with the user and invite counts, whether the content
bucket answers, whether the exams database is in step with its migrations, and
the gap between the server clock and the device you are looking at. A red row
names the dependency that failed; a row that is merely unknown (no build id, no
exams database bound) is a warning, not a failure. The section is read-only, and
the old `/admin/health` address redirects to it.

## The admin one, by hand

```bash
curl -s https://your-instance.example/v1/admin/health \
  -H "authorization: Bearer <admin session token>" | jq
```

```json
{
  "version": "build-123",
  "database": { "ok": true, "users": 42, "invites": 3 },
  "storage": { "ok": true, "bound": true },
  "examsSchema": { "ok": true, "checked": true, "divergences": [] },
  "now": 1765881600000
}
```

| Field | What it means when it is wrong |
|---|---|
| `version: null` | The Worker has no build id: `CF_VERSION_METADATA` is not bound. Harmless, but you cannot tell two deploys apart. |
| `database.ok: false` | D1 did not answer a `COUNT(*)`. Usually a missing binding or an instance that has never been migrated. `users` and `invites` are `null` in that case. |
| `database.users: 0` on an instance that has users | You are pointed at the wrong database. |
| `storage.bound: false` | `CONTENT` is not bound to this Worker. Content serving cannot work. |
| `storage.ok: false, bound: true` | The bucket is bound but refused a one-object list: wrong bucket name, or the binding points at a bucket that no longer exists. |
| `examsSchema.checked: false` | No exams database is bound, so there was nothing to check. Exam mode is off, or the binding is missing. |
| `examsSchema.ok: false` | The exams database is behind `migrations-exams`. Each divergence names the missing table or column and the migration that supplies it; run `npm run db:migrate:exams`. |
| `now` | The server clock. Compare it with the client's if timestamps look wrong. |

Nothing in the answer is content, a student's data, or an identifier beyond
counts. Every probe catches its own error, so the endpoint still answers when a
dependency is down; a health check that fails as a whole tells you nothing about
which piece broke.

## What it does not cover

- **Main-database migration state.** Only the exams database is compared against
  its migrations (`examsSchema` above). For the main database, `docs/deploy-setup.md`
  and the Instance Generator remain the place that says which migrations should
  have run.
- **The email Worker.** Its own `/health` is checked from the admin panel, not
  from here.
- **Client errors.** Nothing is collected from browsers yet.
