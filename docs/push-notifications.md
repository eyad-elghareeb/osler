# Push notifications

Web Push for iPhone/iPad, Android, and desktop. Two student events:

1. **New content / exam published** — content is queued by
   `publishContentObject` (deduplicated per object per day; a manual
   silent publish and a re-publish queue nothing, a scheduled publish
   queues like a manual one). Exams have no publish step — creation is
   the publish moment — so `POST /v1/admin/exams` queues the event
   (one per exam; an exam scheduled to open later is announced when it
   opens, and closing/converting/deleting drops the announcement —
   including mid-fan-out, see below, and including an exam the
   hourly window sweep closes because its `available_until` passed,
   so an exam that opened and closed while the cron gate was off is
   never announced after the fact). Events land in `push_events` with
   their (cohort, semester) slice (migration
   `0076_push_event_semester.sql`) and the hourly cron fans them out
   to students who left content alerts on and belong to the event's
   cohort (home cohort or any live `user_cohorts` membership; no
   cohort = everyone). A semester-stamped pack or exam narrows that
   to the students whose current pointer in the batch sits in that
   semester — the membership pointer first, the legacy
   `users.semester_id` mirror only where the pointer is unset or no
   membership row exists; having merely opened a semester
   (`user_semesters`) does not count, and a left membership is not a
   recipient. A batch-wide event (semester NULL) still reaches the
   whole batch. The slice is judged at fan-out time, so a student
   who moved semesters since the publish is judged by where they sit
   now; subscriptions themselves carry no semester dimension.
2. **Due-review reminder** — one a day at a time the student chooses
   in Settings → Notifications. There is no default time; the toggle
   stays off until they pick one. The client reports its due count
   with the preferences, and the cron only reminds while that report
   is fresh (<36h) and above zero, in the student's timezone.

## Admin alerts

Staff who hold a people queue additionally choose, per event, which
instance events reach their own devices — Settings → Notifications →
Admin alerts (`cloudflare/worker/src/admin-push.ts`, migration
`0071_admin_push_preferences.sql`; the Worker also self-heals the
table). This is the internal alternative to the webhook dispatcher,
which stays deferred and unwired: nothing is sent to an outside URL.

| Event | Default | Who can receive it |
|---|---|---|
| New support ticket | on | instance admins (the ticket queue is instance-only) |
| Ticket reply (student follow-up) | on | instance admins |
| New registration (password or Google) | on | instance admins + the batch_admin of the new account's cohort |
| Student sign-in (password, email code, or Google; never a refresh-token rotation) | **off** | instance admins + the batch_admin of a cohort the account belongs to |
| Semester access request | on | instance admins + the batch_admin of the requested cohort/semester (never the requester's current slices) |

The audience mirrors the admin surface each event belongs to, so a
scoped admin only hears about their own cohort, a global admin hears
everything, and content-only staff — who hold no people queue — hear
none of it. Nobody is notified about their own act. Sign-in alerts
are deduplicated to one per account per UTC day (a registration
claims that day's slot, so joining does not double-buzz), and the
copy follows each admin's stored language (Arabic/English), like the
student events. There is deliberately no publish-failure event:
publishing has no single failure seam, and a half-wired one would
report some failures and silently miss the rest.

Delivery is immediate and best-effort through the same `sendPush`
path as the test send — declarative payload, never silent, dead
subscriptions deleted — handed to `waitUntil` so the filing,
registration, or sign-in that caused it never waits on or fails for
it. `PUSH_CRON_ENABLED` does not gate admin alerts; that gate is for
the hourly student queue. An admin still has to enable notifications
on a device first (same subscription as the student events).

## Shape

- Settings → Notifications asks permission, subscribes with the
  instance VAPID public key, and posts the subscription to
  `POST /v1/push/subscriptions` (signed-in students only; one row per
  device endpoint). iOS only delivers push to an installed Home
  Screen app, so a non-standalone iOS browser sees the install hint
  instead of the enable button.
- `cloudflare/worker/src/push.ts` signs the VAPID JWT (ES256),
  encrypts the payload (`aes128gcm`, RFC 8291), and posts to the
  subscription endpoint. Endpoints are allowlisted to the real push
  services (FCM, Apple, Mozilla, Windows) so a crafted subscription
  cannot aim the Worker at an arbitrary URL. Endpoints and keys are
  canonicalised on subscribe, and an endpoint moves to another
  account only when the caller presents the subscription's own
  `p256dh`/`auth` keys — knowing the endpoint URL (in any spelling)
  is not enough to reassign or silence someone else's device.
- The payload is declarative — `{web_push: 8030, notification:
  {title, body, navigate}}` — so iOS 18.4+ renders it with no service
  worker code. Older browsers get the same payload through the
  root-scoped service worker's `push` handler in `src/sw.ts`;
  `notificationclick` focuses the app and navigates. `navigate` is
  validated as a same-app path on both sides.
- A push is never silent (Apple revokes a subscription whose push
  shows nothing). 404/410 from a push service deletes the row.
- Fan-out is paginated and resumable (migration
  `0065_push_fanout_cursor.sql`): the cron leases an event instead of
  marking it sent up front, reads recipients in subscription-id order
  a page at a time, and persists its cursor after every page.
  `sent_at` is stamped only when the last page finishes, so an event
  with more recipients than one run's send budget
  (`PUSH_FANOUT_BUDGET_PER_RUN`, default 25) — or a run that dies
  mid-fan-out — resumes next hour where it stopped instead of
  dropping everyone past the first page. A subrequest ledger also
  bounds the whole run (40 free / 900 paid, from the plan budget):
  D1 statements count alongside sends, so single-recipient reminders
  run about 7/hour on free instead of dying at the subrequest wall. A transient failure (push
  service 429/5xx, refused VAPID credentials, a thrown fetch such as
  the Workers subrequest cap) stops the run at that subscription and
  retries it first next run; after 24 consecutive transient failures
  at the same subscription it is skipped so it cannot block the
  queue. Before every page the fan-out re-checks that its lease is
  still live, so an exam closed or converted while a run holds the
  lease stops at the next page instead of announcing a closed exam
  to everyone past the first page; the dropped row stays stamped as
  the dedupe tombstone, so a later edit of the closed exam cannot
  resurrect the announcement. Due-review reminders queue as ordinary
  pending events (deduplicated per student per local day) and the
  preference scan pages past 500 students, so neither the dedupe row nor the scan
  cap can lose a reminder.
- The service worker handles `pushsubscriptionchange`: it
  re-subscribes with the old subscription's options and stashes the
  new subscription in Cache Storage, and the app posts it to
  `POST /v1/push/subscriptions` on next open (the worker has no
  session token of its own). The stash is cleared at logout and when
  notifications are turned off, so it can never be posted under a
  different account on a shared device.
- `POST /v1/push/test` sends a test to the student's own devices
  (rate-limited). Manual sends come first.

## Turning it on for an instance

1. Generate a VAPID key pair (any Web Push tool; P-256).
2. Set the secrets — never commit them:
   `wrangler secret put VAPID_PUBLIC_KEY`,
   `wrangler secret put VAPID_PRIVATE_KEY` (base64url raw private
   scalar), and `VAPID_SUBJECT` (`mailto:` or `https:` contact).
3. Apply migrations `0062_push_notifications.sql`,
   `0065_push_fanout_cursor.sql`,
   `0071_admin_push_preferences.sql`, and
   `0076_push_event_semester.sql` (the fan-out reads the
   cursor/lease columns 0065 adds, so apply it before deploying the
   Worker; 0071 self-heals if missed, but apply it anyway). Apply
   0076 together with the Worker deploy, not long before it: it
   tombstones pending exam announcements queued without a semester
   slice (they cannot be narrowed from the core database, and a
   semester exam among them would otherwise fan out cohort-wide),
   and an old Worker left running after it would queue new
   cohort-only exam rows. On a database that has not applied 0076
   yet, semester events fail closed — they queue nothing rather
   than fall back to a cohort-wide row — while batch-wide events
   keep queueing in the old shape.
4. Deploy, enable notifications on a real device, and send the test
   from Settings → Notifications.
5. Only after a test push lands on a real device, set
   `PUSH_CRON_ENABLED=true` (Worker var) so the hourly cron starts
   the content/reminder fan-out. Without it, only manual test sends and admin alerts
   go out — but the stale-event cleanup still runs every hour, so
   events queued during the manual-test phase older than 48h are
   dropped instead of flooding out when the gate opens.

Without VAPID keys the feature is off and every surface says so
plainly: the settings section shows "not set up on this instance
yet" and the subscribe/test/preferences routes return 503 (so the
client's hourly due-count report writes no D1 rows either).
