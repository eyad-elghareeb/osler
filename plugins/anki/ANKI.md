# Anki export

Export Osler questions and flashcards to Anki. Direction is **Osler → Anki
only**: Osler never reads from Anki and there is no reverse sync; edits you
make in Anki stay in Anki. After exporting, **sync in Anki yourself** if
you want the cards on other devices — Osler does not claim they reached
your phone.

## Paths

- **Desktop (primary):** the Osler website talks to AnkiConnect on your own
  computer (`http://127.0.0.1:8765`). Keep Anki Desktop open. This covers
  Anki Desktop, and through Anki's own sync, AnkiWeb and mobile.
- **Mobile / fallback:** download an `.apkg` file and import it yourself in
  AnkiDroid, AnkiMobile or Desktop. Osler does not try to open the app from
  the browser. AnkiWeb itself has no official API/import path, so input
  always happens through a real client.
- **No queue:** there are no pending tasks, polling or deferred delivery.
  Export is immediate and local, or an `.apkg` file. (The older queued
  flashcard `.apkg` builder — 5000 cards / 50MB media / 7-day expiry — is a
  separate pre-existing product path.)

## Enabling the link

**Export to Anki** is visible wherever the content may be exported (in a
quiz, after reveal and never in exam mode). It is not gated on AnkiConnect:

1. **Download .apkg** works without AnkiConnect, Anki Desktop, a connection
   test, or a prior visit to Settings. If the official **Anki export**
   plugin (`osler.anki`) is not installed yet, the export dialog offers to
   install and enable it inline, then shows the download.
2. **Send to Anki Desktop** is the optional AnkiConnect path. It tests the
   local connection before reserving any cards; Settings → Plugins → Anki
   export can also run that test and shows the last result.
3. If Anki is closed or AnkiConnect does not respond, choose **download
   `.apkg`** or open Anki yourself and press **try again**. The site cannot
   open the Desktop app for you.

### Installing AnkiConnect (one time)

The same steps are shown in Osler itself (Settings → Plugins → Anki
export, and in the export dialog):

1. Download AnkiConnect from its official AnkiWeb page:
   <https://ankiweb.net/shared/info/2055492159>
2. Or, in Anki Desktop, go to **Tools → Add-ons → Get Add-ons** and enter
   the add-on code `2055492159`.
3. Restart Anki Desktop after installing, and keep it open while you
   export.
4. Back in Osler, test the connection (or send to Anki Desktop) and allow
   this exact Osler site when AnkiConnect asks.

The companion **Osler Anki Setup** add-on (`plugins/anki/anki-addon/` in this repo)
eases setup inside Anki: it detects AnkiConnect, offers to install it from
its official AnkiWeb Add-ons source (code `2055492159`) only after telling
you what will be installed, why, from where, and that Anki may need a
restart — never silently, never from an unofficial source — allows your
exact Osler origin(s) in AnkiConnect (never `*`; multiple explicit origins
for forks, reviewable/removable, non-HTTPS warned), creates/verifies the
Osler note types without overwriting edited ones, and tests the
connection. Publishing it to AnkiWeb Add-ons (name/publisher account) is
deferred to the publishing stage; until then build the `.ankiaddon` from
the repo (see `plugins/anki/anki-addon/README.md`).

## What you can export

- Current question (after reveal; never in exam mode), current flashcard,
  a flashcard deck/folder, and **bulk from Wrong & Flagged** in the
  tracker (verified server-side against your synced tracker records).
- Cards include the explanation, images, and a link back to the original
  question (opening it needs your normal login/entitlement).
- MCQ cards are interactive: tap a choice, it locks, correct turns green
  with ✓, a wrong pick turns red with ✗ and the correct one is
  highlighted. No scheduling change, nothing is sent back to Osler. With
  JavaScript off, choices still show and the answer is on the back.
- **Deck choice every time:** mirror the question's location structure
  (default, `Osler::<...>::<pack>::<chapter?>`), or one deck for all.
- Exporting the same question again: choose **update existing**, **new
  copy**, or **skip**. Desktop update via AnkiConnect is the trusted path:
  Osler fields update, your `PersonalNotes`, tags and scheduling are
  preserved. `.apkg` notes carry the same identity/GUID so a client that
  updates in place preserves scheduling; if a client cannot update without
  replacement, take a new copy now or defer the update to Desktop — Osler
  never silently replaces. Exporting/updating the same card from two
  devices warns before overwriting; you choose update/copy/skip.

## Limits (super-admin configurable)

Defaults; `0` disables a category. Paid limits are narrower than free, and
there is no whole-bank extraction.

| Category | Daily per student | Per bulk batch |
|---|---:|---:|
| Free content | 200 cards/day | 100 cards |
| Paid content | 50 cards/day | 25 cards |

| Item | Default |
|---|---:|
| One bulk batch (text + images) | 25MB |
| One image | 2MB max |
| Images per card | 10 |
| Explanation/text per card | 100KB |

Daily counters are cumulative per student/category in the configured
timezone (default `Africa/Cairo`); splitting batches or switching between
Desktop and `.apkg` does not bypass them. A card counts the first time
the server delivers its fields to you (reserve, `.apkg`, or a plugin
content read) and copies always count; re-exporting a card the server
already delivered to you — update or skip — does not count again. The
server decides "already delivered" from its own hash ledger, not from a
client claim, and counting happens at delivery rather than on a later
completion report, so an abandoned export cannot be repeated past the
limit. A failure before delivery does not count. Oversize cards
are excluded with a reason, batches split automatically by count/size,
and images are deduplicated by hash. Image resizing/compression is not
done server-side yet: size/count limits are enforced and oversize media is
excluded.

Per-cohort/semester overrides beat instance limits (semester > cohort >
instance). Admin UI: Settings → Plugins & Anki (super admin only).

## Entitlement and reservations

Export resolves content on the server against your cohort/semester scope
and paid entitlement; unentitled or out-of-scope items are excluded with a
reason and no content leak. An export you **started while entitled**
(a short-lived reservation, 30 minutes) completes even if the
subscription ends before local delivery or `.apkg` download; any new
export after expiry uses current entitlement.

Accounting is light by design: daily counters, short-lived reservations,
and a ledger of SHA-256 hashes of exported card identities (no card
content or readable history; deleted with the account). What you
exported is visible in Anki itself.

## Troubleshooting

- **Connection test fails:** Anki Desktop open? AnkiConnect installed and
  Anki restarted since? Exact Osler origin allowed in AnkiConnect
  (`webCorsOriginList`), not `*`? The Osler add-on's setup dialog checks
  all three.
- **Export button missing:** in a quiz it only appears after reveal and
  never in exam mode. It does not need AnkiConnect or a Settings visit;
  the dialog's **Download .apkg** path installs/enables the official
  plugin inline if needed.
- **Limit reached:** the dialog shows remaining free/paid counts and the
  reset time. Re-exporting cards already delivered to you does not consume the daily count.
- **Cards not on phone:** export once, then sync in Anki. Osler is not
  responsible for Anki sync after export.
- **Real-client verification:** import/update behaviour in Anki Desktop,
  AnkiDroid and AnkiMobile still needs checking in those clients; the
  automated tests cover the server, `.apkg` writer and add-on helpers.
