# Push notifications

Web Push for iPhone/iPad, Android, and desktop. Two events only:

1. **New content / exam published** — content is queued by
   `publishContentObject` (deduplicated per object per day; a manual
   silent publish and a re-publish queue nothing, a scheduled publish
   queues like a manual one). Exams have no publish step — creation is
   the publish moment — so `POST /v1/admin/exams` queues the event
   (one per exam; an exam scheduled to open later is announced when it
   opens, and closing/converting before the fan-out drops it). Events
   land in `push_events` and the hourly cron fans them out to students
   who left content alerts on and belong to the event's cohort
   (home cohort or any live `user_cohorts` membership; no cohort =
   everyone).
2. **Due-review reminder** — one a day at a time the student chooses
   in Settings → Notifications. There is no default time; the toggle
   stays off until they pick one. The client reports its due count
   with the preferences, and the cron only reminds while that report
   is fresh (<36h) and above zero, in the student's timezone.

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
  cannot aim the Worker at an arbitrary URL.
- The payload is declarative — `{web_push: 8030, notification:
  {title, body, navigate}}` — so iOS 18.4+ renders it with no service
  worker code. Older browsers get the same payload through the
  root-scoped service worker's `push` handler in `src/sw.ts`;
  `notificationclick` focuses the app and navigates. `navigate` is
  validated as a same-app path on both sides.
- A push is never silent (Apple revokes a subscription whose push
  shows nothing). 404/410 from a push service deletes the row.
- `POST /v1/push/test` sends a test to the student's own devices
  (rate-limited). Manual sends come first.

## Turning it on for an instance

1. Generate a VAPID key pair (any Web Push tool; P-256).
2. Set the secrets — never commit them:
   `wrangler secret put VAPID_PUBLIC_KEY`,
   `wrangler secret put VAPID_PRIVATE_KEY` (base64url raw private
   scalar), and `VAPID_SUBJECT` (`mailto:` or `https:` contact).
3. Apply migration `0062_push_notifications.sql`.
4. Deploy, enable notifications on a real device, and send the test
   from Settings → Notifications.
5. Only after a test push lands on a real device, set
   `PUSH_CRON_ENABLED=true` (Worker var) so the hourly cron starts
   the content/reminder fan-out. Without it, only manual test sends
   go out.

Without VAPID keys the feature is off and every surface says so
plainly: the settings section shows "not set up on this instance
yet" and the subscribe/test/preferences routes return 503 (so the
client's hourly due-count report writes no D1 rows either).
