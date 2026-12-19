# Breaking changes, removals and changed defaults

Everything here can surprise someone who upgrades without reading it. Each item
says what it breaks and what to do about it.

## 1. Content is students-only

`50bd56d0`, `29b4eba3`

`/v1/content/*` and `/v1/content-manifests/*` now require either a signed-in
session or a guest credential minted by the Worker. The check runs before any
cache lookup. Responses are `private` with `Vary: x-osler-guest`, so no edge or
proxy can answer them without the Worker.

What still works anonymously: `/v1/config`, `/v1/curriculum`,
`/v1/content-version`, and exam assets through a ticket.

What breaks:

- any script, embed or third-party client that fetched content URLs without a
  credential now gets 401;
- the lite client needed the same change (`lite/js/api.js` carries it);
- the content edit feed (`/v1/content-edits`) is gated the same way;
- guest presence, analytics ingest and qbank stats need a credential too, and the
  qbank contributor id is now the credential's, not a client-chosen one.

Admin reads follow the write rule: a content admin's list is filtered by
`created_by`, and a single object read is owner-or-admin. Published content stays
readable, which is what `duplicate_content_object` needs.

## 2. Media URLs carry a token that expires in 15 minutes

`3212079b`, `63c34b20`, `d56d5773`, `de0c3b24`

A URL is the leakiest place a bearer can sit: Workers Logs records the request
line, Referer hands it to outbound links, it lands in browser history. So the
week-long guest credential no longer travels in media URLs. What travels is a
media token: same HMAC construction, its own key label and `typ`, 15 minutes,
stateless, in the `m` query parameter. The guest credential stays the device's
identity and still rides `x-osler-guest` (or `?g=`) for fetch callers.

What breaks: anything that captured a content URL and expected it to work later
than 15 minutes. Cached packs still play with no token at all, because the
service worker strips both `g` and `m` from cache keys.

Two windows are documented rather than fixed: URLs built before the first mint on
a cold boot still carry `?g=` (a mint before first paint is not possible in a
static export), and a lecture longer than 15 minutes rebuilds its stream on
expiry while keeping position and play state.

## 3. Guest credentials can be revoked centrally

`3832c40b`

`POST /v1/admin/guest/revoke` bumps a guest epoch carried in the instance config.
Every credential and media token minted under an older epoch is rejected.
Sessions are untouched. Before this, the only way to kill every guest credential
was rotating `JWT_SECRET`, which logged every student out.

## 4. MCP OAuth tokens expire

`8300c60c`, `d89e1089`, `0024`

- OAuth-issued tokens get a 60-day expiry. Hand-minted tokens are unchanged, and
  a hand-minted token can still be permanent on purpose.
- The token response now returns `expires_in`.
- Granting **admin** scope to a redirect host that is not the instance's own now
  requires typing that host. Enforced in the POST handler, not only on the page.
- The consent page shows the redirect host first, flags a foreign one, and says
  when the client has never been authorised here. The first-time check asks
  `api_tokens`, because the code rows it used before are deleted on exchange.

What breaks: an OAuth client that has been connected for more than 60 days, and
any client that expected to grant admin scope to its own host without a human
typing it.

## 5. MCP scope is narrower for a content admin

`e1713e36`, `4f66a104`, `42f1b460`, `8100e2ad`

- Content metadata reads (`status`, `target_path`, `published_r2_key`) apply
  `created_by` for a `content_admin` token. Full admin scope still sees
  everything.
- `bulk_set_titles` and `setPackTargetPath` no longer reach another author's
  published pack.
- Content validation is owner-or-admin, so a content admin can no longer make the
  Worker parse another author's draft.
- Exam tools carry the token's real scope instead of a fabricated admin role.

What breaks: a content-admin automation that relied on seeing or renaming other
authors' objects. That was the hole; it is now closed on purpose.

## 6. The desktop app is a different program

`7496925e`, `444f1f79`, `31780a25`, `a364d3a7`

`tauri-admin/` is deleted: 175 files, -52,391 lines. So are
`crates/tauri-call-sites` (which existed only to mirror its call sites), the
Windows transition bridge and the packaging that built it, and the two
`osler-core` modules that existed only for the bridge (`local_storage`,
`desktop_transition`).

What replaces it: `native-instance-manager/`, one Rust binary with no webview,
version `0.6.0`, shipped as a per-user Windows setup
(`osler-native-0.6.0-windows-x64-setup.exe`) that installs to
`%LOCALAPPDATA%\Programs\Osler Instance Manager`. It is **not code-signed**, so
SmartScreen warns on first run.

The upgrade path changed with the bridge: there is no longer an in-place
transition from the old Tauri app. The setup refuses to install beside it, and
`RELEASE-NOTES.md` tells the owner to uninstall the old app first. The instance
list survives, because both apps read `%APPDATA%\com.osler.admin\instances.json`.

The `osler` command line survives, with the same name, subcommands (`deploy`,
`migrate`, `update`, `status`), output and exit codes. It now ships beside the
window in the same crate, and the installer carries both. It is still not on
`PATH`, because the Tauri install never put it there either.

## 7. A desktop D1 export is table-by-table, and restore rebuilds the index

`927977aa`, `39dcb0ea`

`wrangler d1 export` refuses any database with a virtual table, and this schema
has `content_fts`. The generator's whole-database export therefore failed on
every real instance, and its restore refused to run because the safety export in
front of it failed first. The export now lists the ordinary tables (skipping
`sqlite_%`, `%_fts%`, `_cf_%`), exports each with `--no-schema`, and joins them
into the one `.sql` file the rest of the app expects. A restore applies that file
and then rebuilds `content_fts`; if the rebuild fails the rows are still restored
and the response says `searchIndexRebuilt: false` with the command to fix it.

What breaks: anything that assumed the export was a faithful whole-database
dump. It is not, and it cannot be. Time Travel remains the only whole-database
undo.

## 8. Direct `localStorage` is no longer allowed in app code

`c84498a2` and the `refactor(storage)` series

Every persisted read and write goes through one guarded door,
`@/lib/osler/local` (`readLocal`, `writeLocal`, `removeLocal` and the session
variants), which keeps a last value in memory, reports whether the write
persisted, and follows other tabs. `audit:local-storage` is wired into the build
and fails on a direct access outside that module and the three inline pre-paint
scripts. The baseline went from 178 files to the pre-paint scripts only.

What breaks: a patch or fork that reads `localStorage` directly now fails the
build, and code that assumed a write succeeded needs to read the return value.

## 9. Sync payloads grew, and some merges changed

`bcbb2f57`, `044f06fc`, `84aa7e33`, `f3c59ff6`, `44907c14`, `9670720b`,
`5f0c02b4`, `19c801cd`

- A device-move backup now carries library bookmarks, ink annotations and the
  settings that are work (reading positions, epub highlights, quiz settings,
  goal). Older files still import: a missing key is simply not restored.
- Ink over the 1 MB payload cap is left out with an `osler_annotations_omitted`
  marker, and both the export screen and the restore card say so.
- A two-device note edit keeps the losing text as its own note marked
  `conflictOf`, so conflict copies will appear where none did before.
- Flashcard `reviewCount` and `correctCount` merge monotonically (max, not sum),
  so a count can no longer go backwards.
- Tracker cards stranded by a board deleted on another device are moved into the
  first live board, with a one-time notice.
- A timed qbank session with no stored deadline resumes and says the clock is
  gone instead of silently becoming untimed.
- An epub position now records its section; a legacy record still resumes on its
  CFI alone, and a position whose section no longer exists is cleared with a
  toast rather than opening at a random chapter.

## 10. A pending edit writes both copies, and search covers more kinds

`a6e0772f`, `5062d791`, `24cd4d5e`

Two behaviour changes that are easy to miss:

- **An author may edit their own pack while it is under review.** The edit now
  writes the review candidate first and the draft second, and puts the candidate
  back if the draft fails, so a reviewer never approves a body the author does not
  believe they submitted. The result carries `duringReview`. Before this, an edit
  during review either diverged from the candidate or was refused outright.
- **Search indexes flashcards and OSCE stations**, not just question text. A hit
  now carries `kind` (the type) and `opens` (where it lands), because a card and a
  station have no page of their own. Only the face a student sees before answering
  is indexed: never a flashcard's back, never a station's diagnosis, hidden profile,
  patient opening or rubric. Library articles stay titles-only by decision, and
  written packs are excluded because no student route opens them by uid.
- **A partially indexed pack is now visible.** A deck larger than the per-pack cap
  reports `capped_packs` through the search status endpoint instead of claiming to
  be indexed whole.

What breaks: a client that assumed a search hit is always a question, and anything
that read the search status without the new column. The hit shape is additive
(`kind` and `opens`), and migration 0036 is deploy-order tolerant.

## 11. Changed defaults and new config keys

Every new key is off, unset or backward-compatible by default. A typo is treated
as unset, deliberately, so a mistake can never lock a running instance.

| Key | Default | Effect when set |
| --- | --- | --- |
| `worker.access.mode` | unset (open) | Only the literal `"invite"` turns invite-only on |
| `worker.access.allowGuests` | `true` open, `false` invite | Whether guest credentials may read content |
| `worker.access.requestsOpen` | `false` open, `true` invite | Whether `POST /v1/access/request` accepts submissions |
| `worker.access.requireEmail` | `false` | Refuses account creation with no email, and closes the guest tier |
| `worker.paidPlan` | `false` | Raises the capacity caps; only a literal `true` counts |
| `worker.cohorts` | unset (one default cohort) | Hostname to cohort map, plus a default cohort |
| `worker.origins` | unset | Extra allowed origins, exact match on a normalised origin |
| `worker.email.provider` | unset (old precedence) | `cloudflare`, `binding`, `relay` or `resend` |
| `worker.analytics.learning` | off | Only the literal `"ae"` turns the Analytics Engine path on |
| `worker.billing` | unset (nothing is sold) | Plans, the packs sold on their own, and the four copy-protection switches; see [`22-paid-access.md`](./22-paid-access.md) |

`worker.paidPlan` deserves a note: before it, the daily caps were hardcoded
free-tier numbers, so a paid instance ran free limits and nothing said so. The
free column is what every instance already had, so the default changes nothing;
what changes is that the numbers now live in one table
(`cloudflare/worker/src/plan-limits.ts`, documented in `docs/plan-limits.md`).

## 12. Files and scripts that moved

| Then | Now |
| --- | --- |
| `docs/instance-restore-drill.md` | `docs/instance-backup-and-restore.md` |
| `scripts/restore-drill.mjs` | `scripts/restore-rehearsal.mjs` |
| `tauri-admin/` | `native-instance-manager/` (and `crates/osler-core/`) |
| `docs/tauri-admin.md` (the operator guide) | `docs/desktop-app.md`, rewritten as a "what replaced what" note |
| `tauri-admin/src/bin/osler.rs` | `native-instance-manager/src/bin/osler.rs` |

The rehearsal script also changed behaviour: it discovers every migration each
run instead of applying a remembered list of six, refuses a database or config
name that looks like a real instance, and aborts on any wrangler call that is not
`--local`.

## 13. Code that was deleted outright

- `tauri-admin/` (app, frontend, CI and release jobs).
- `crates/tauri-call-sites/`.
- The Windows transition bridge, its NSIS script and its rehearsal scripts.
- `crates/osler-core/src/local_storage.rs` and `desktop_transition.rs`.
- The dead `stickyNotes` store.
- `storage.clearPack` (async, no callers, and shaped like a bug: it resolved even
  when its writes failed).

## 14. What was deliberately left unproven rather than finished

Several features ship behind a flag or with a refusal instead of a guess. They are
listed in [`21-what-is-not-proven.md`](./21-what-is-not-proven.md); the two an
operator will meet first are the native Migrations controls (Apply, Put back,
cloud prune and the restore rehearsal refuse in 0.6.0) and the AI DeepSeek path
(no real call has been made).
