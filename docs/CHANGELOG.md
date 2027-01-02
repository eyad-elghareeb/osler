# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Empty hubs tell admins what to do next, and the docs stop drifting

A brand-new instance no longer greets everyone with a bare "Coming
soon": the QBank, Library, OSCE and Videos hubs now say nothing has
been published here yet, and a signed-in admin or content admin also
gets the next step — add the first pack in the content admin and
publish it — with a link straight there, in English and Arabic.

The contributor and operator docs were checked claim by claim against
the code: the test story (prebuild chain, Worker Vitest, e2e, CI),
conduct/security reporting, OSCE station time in minutes, numeric
1-5 MCQ difficulty, `readTimeMin`, query-param routing, pinch zoom,
and Cloudflare Access as an optional outer door rather than a shell
gate. SELF-HOSTING and the overview list the opt-in exam engine:
`DEFAULT_CONFIG` keeps exams off by default, while the shipped
`public/osler.config.json` stays enabled as the maintainer instance's
baked fallback, with the fork guidance spelled out — set it `false`
until the `EXAMS_DB` binding exists. A new
`npm run audit:docs-drift` in the prebuild chain pins the mechanical
claims — referenced paths and scripts, engine and palette lists,
the `DEFAULT_CONFIG` exam default, and parity between the two copies of the
content-authoring guide — so they fail the build instead of drifting
quietly again.

### Admin analytics answers are private, the edge copy stays public

Admin analytics answers now carry `cache-control: private` to the
admin — on a miss, on a hit, and on a 304 either way — so no shared
cache between the edge and the tab keeps an aggregate from behind the
admin gate. The copy stored in the edge cache stays public and
cacheable, so dashboard polls still share one computed response.

### Offline readiness is declared by the worker, not assumed

Background precaching used to mark itself complete the moment it posted
the URL list to the service worker, and the worker's ack reported the
number of URLs requested rather than the number that landed — so
"precached" could be true over an empty cache. The sweep now fetches with
bounded concurrency and a per-URL timeout, the ack carries the worker's
own ok/failed counts, and completion only flips on a clean sweep (URLs
the origin marks never-store, like the content-version stamp, count as
skipped rather than failed, or no sweep could ever be clean). Data
Saver now also skips content manifests, as the precache header always
promised. Bulk pack downloads run three at a time in the worker instead
of every leaf at once, pack-registry updates are serialized so concurrent
completions cannot lose a registration, queued packs heartbeat so the
download watchdog does not fail them while they wait, cache clearing
waits for the worker's acknowledgement (clears the registry, and stops
pre-clear downloads from repopulating the cache), and cache-size
reporting sizes entries in bounded parallel so a large library no longer
outlives the Settings stats window.

### A verification click no longer activates a stranger's password

An account registered with someone else's email address and an
attacker-chosen password sat unverified, its password login gated —
until the mailbox owner clicked the verification link or signed in
with a mailed code. Either act stamped the address verified and
switched the attacker's password on. Confirming a verification link
for an unverified password account now also asks for that account
password, a login code signs the mailbox owner in without verifying
the address while such a password exists, and a mailbox password
reset verifies the address as it replaces the password. Passwordless
accounts verify from the link or code exactly as before.

### Paid no-select now covers choices and the alternate player

The previous round scoped prose text under a paid pack's no-select
policy, but choice text, the alternate player's stem and window body,
and the desktop chrome restore still carried unconditional
`user-select: text`, which beats the inherited policy. All three now
obey it; selection everywhere else is unchanged. The MCP guide's
human-approval list also names `set_paid_pack`, which the previous
round parked for approval.

### The notes editor speaks Arabic all the way through

In the Arabic notes editor the block-style selector still read
"Paragraph" and its menu listed "Heading 1" to "Heading 6" in English,
because those labels come from the editor library rather than Osler's
own strings. The selector, the slash menu's groups and items, the link
placeholder and the image caption placeholder are now named in the UI
language in both dictionaries.

### Exam results open after the sitting, not on the first submit

An exam set to release automatically used to publish its grades as soon
as the first attempt was fully graded — while the window was still open,
so that student could read the answer key and retake with it, or hand it
to a classmate who had not started. Results now open only once no new
attempt can start (the window has ended, or an admin closed the exam)
and every attempt is graded; a released exam accepts no new attempts.
Manual release stays an explicit admin override. The exam form's option
is renamed from "Immediate" to "Automatic" to say what it now does.

### The admin home page no longer spins forever

Opening `/admin` could leave the panel on a spinner indefinitely: the
batch workspace rewrites the bare address to include the batch
(`?cohort=…`) once it loads, and that rewrite cancelled the redirect to
the dashboard, with nothing left to retry it. The redirect now waits
for and carries the batch, so `/admin` lands on the overview as
intended. The Arabic single-attempt exam option also lost a stray
English word.

### Article text can be selected on phones again

On a phone the article reader rides a swipe-back layer, and that layer
switched text selection off for everything inside it: a long-press
selection came back empty, and the context menu offered Copy link but
never Copy, so the selection-gated Translate item was unreachable too.
Article text now stays selectable under the swipe-back layer (the
gesture itself is unchanged), except where a paid pack's no-select
policy applies. Desktop selection was restored in the previous round;
this closes the phone half of the same fault.
### Results no longer invent a peer percentile

The results hero claimed "You scored higher than {n}% of users" where n was
computed from the learner's own score, and the PDF score card carried the
same number as a percentile column. No peer data stood behind either. The
hero now shows the learner's best score on the pack so far beside the
previous-attempt delta, the PDF card's middle column is pace (total and
average time), and a new `audit:score-claims` gate in the prebuild chain
fails if a score-derived peer claim returns. Per-question peer choice
percentages are unchanged: they already render only from real peer data
above a minimum sample.

### Touch and screen-reader access to controls that were mouse-only

Several controls existed for a mouse and not for anyone else. The close
buttons built into dialogs, sheets and toasts were 16–24px targets; they
are now 36px, with the icon unmoved. Row actions in the Content Studio
category rail, the curriculum tree, the tracker card editor and the
Mermaid branch editor revealed only on hover — in two cases gated on
viewport width, which left tablet touch (wide, but no hover) with
invisible actions; they now reveal by hover capability and show at rest
on touch. QBank navigator cells carried their state in colour alone; the
accessible name now states answered / unanswered / correct / incorrect /
flagged / current in both the sheet and the desktop strip, with the
outcome named only once revealed so a live exam leaks nothing. Loading
and content-unavailable states announce themselves (`role="status"` /
`role="alert"`), and skeleton placeholders are hidden from assistive
technology instead of reading as empty structure. A new
`audit:hover-reveal` gate in the prebuild chain fails on hover-only
reveals without a touch or keyboard form and on unnamed or undersized
built-in close buttons.
### First-load JavaScript has a budget, and heavy libraries are checked

Every route now carries a checked-in first-load JavaScript budget
(`scripts/bundle-budget.json`, measured gzip bytes plus headroom), and CI
fails when a route grows past it, when a new route ships without a budget
entry, or when an entry outlives its route. Bundle sizes were already
printed to the CI log, but a report nobody diffs cannot stop a route
quietly gaining a whole library; raising a budget is now a reviewed part
of the change that moved the number. The heavy-library audit — charts,
video, EPUB, peer sync, the markdown editor, the PDF reader and
exporter, maths rendering and the drawing editor must stay on-demand
chunks, never first-load — also runs in CI now; it existed as a script
no job ran, and it cannot run before the build it inspects. Nothing a
student sees changes; this is the guard that keeps first load from
creeping while nobody is looking.

### Sample packs repaired, search rows speak the UI language

The two sample quiz packs now carry a meta block — the Arabic pack
declares `lang: ar`, so it renders right-to-left with an Arabic title
and description instead of its English folder name. The beta-blocker
question no longer keys atenolol beside two other beta-1-selective
agents, correct answers are spread across option positions instead of
clustering at one index, the Arabic typos are fixed, and explanations
say why the closest wrong answer is wrong. A new
`audit:content-quality` gate in the prebuild chain checks every
shipped pack for meta completeness, duplicate stems, answer-position
skew, empty explanations and invalid difficulty, with the 28 legacy
packs that predate the meta rule ratcheted in a baseline that can only
shrink.

Global search rows no longer bake English into the cached index: the
pack meta line ("15 items"), "Untitled note/drawing", the Drawing
badge and article reading times resolve in the UI language at render,
with item counts pluralised by the language's own rules. Notes are
indexed by their full body (capped at 20k characters) instead of the
120-character preview, so a word deep in a note finds it. Pack titles
in manifests now prefer the pack's authored `meta.title` over the
folder name in both the local generator and the Worker, so
Arabic-titled packs display in Arabic; searching the English folder
name still finds them.

### Metadata text gets its own 11px step

Badges, timestamps and helper text now render at 11px (`text-2xs`),
distinct from secondary text at 12px (`text-xs`) and body text at 14px.
The two smallest steps previously rendered at the same 12px, so metadata
competed with the content beside it and long labels ellipsised sooner on
phones. Arabic labels keep their +10% optical compensation, now measured
from each label's own size; the page eyebrow, section headings and stat
labels previously rendered at 17.6px in Arabic, larger than body text.

### Sync pushes only what changed for the heavy kinds

Answering one question no longer re-uploads the whole question bank.
For the five heavy kinds (annotations, qbank, sessions, notes,
flashcards) the client now keeps a local hash baseline of what the
server last held and pushes only the records that changed — deletions
included — in the same `{ kind: { records } }` body the worker has
always union-merged, with the same per-kind optimistic-concurrency
headers. The first push for an account is always the full kind; a
missing, corrupt, or mismatched baseline also falls back to a full push
or a reconcile pull, never to assuming the server has data it may not.
Stored data is untouched: no schema or format change on the server,
older clients and older workers keep working in both directions, and
session deletions now propagate instead of resurrecting on the next
pull. Signing into an account on a device that holds guest or another
account's data now syncs nothing in either direction until the
keep-local / keep-cloud / merge choice is made — the account's saved
Gemini key is not applied to the device, and queued support tickets
are not delivered under the new account, until that same choice.

### Sync push answers with snapshot tokens, not the merged documents

`PUT /v1/sync` no longer echoes every merged record back in its response.
Each pushed kind now answers with only `{ "updatedAt": … }` — its new
snapshot token — alongside the existing `quota` envelope and the per-kind
`errors` map when a kind is refused. Nothing in the app read the echoed
records (the client converges through its pull, and older clients already
ignore everything but `updatedAt`/`errors`/`quota`), so every push was
paying to serialize and download whole documents for nothing. External API
consumers that read `records` from the push response should read the merged
documents from `GET /v1/sync` instead. Stored data is untouched: no schema
or format change, and existing documents merge exactly as before.

### Full-screen surfaces clear the window controls on desktop PWA

In the installed desktop app (Window Controls Overlay), three more
full-screen surfaces put their top-corner actions underneath the native
minimise/maximise/close buttons: the OSCE voice call overlay (end call),
the maximised notes panel (restore/close), and the admin student quiz
preview. Their top bars now reserve the native controls column and drag
the window like the session bars do. The reservation is also physical
rather than direction-relative now, so in the Arabic UI it reserves the
column the OS buttons actually occupy instead of the mirrored one.

### Image viewer clears the window controls on desktop PWA

In the installed desktop app (Window Controls Overlay), the full-screen
image viewer's close button sat underneath the native minimise/maximise/
close buttons in the top-right corner. It now shifts clear of that column,
the zoom indicator clears left-side window controls, and the viewer no
longer lets the titlebar drag region swallow clicks along the top edge.

### Q-Bank builder starts with sources, and reads lighter on phones

The Custom test builder now opens with the source packs (step 1) and puts
Test Mode below them (step 2), so the first decision is what to study.
Step numbers follow the sections actually on screen instead of skipping
when the conditional Tags/Chapters sections are absent. The hub subtitle,
source hint, and Timed/Tutor descriptions are shorter in English and
Arabic, and the builder's gaps tighten below the desktop breakpoint.

### Arabic percentages put the sign before the number

Every percentage in the Arabic UI now reads `٪50` — the Arabic percent
sign before the digits — instead of the Latin `50%` most surfaces used to
print (a couple of strings already used `٪`, after the number). English
is unchanged. One helper, `formatPercent` in `src/lib/number-format.ts`,
owns the rule for code-built figures (scores, accuracy, zoom, quotas,
deltas, count-up stats, the PDF score summary and share cards), the
Arabic dictionary writes the sign before its placeholder (`٪{n}`), and
the translation runtime isolates sign and digits together so the bidi
algorithm cannot separate them inside an Arabic sentence. The decision
is recorded in `docs/numerals.md`.

### Voice model and rate fields no longer clip or overlap at 768px

The voice card's model/rate and ceiling/enabled rows still split into two
columns at the `sm` viewport breakpoint, but inside the admin and settings
sidebars the card is only ~186px wide at a 768px viewport, so each field
was ~87px and the metered rate was cut off; the model select also sized
itself to its label (`w-fit`) and painted over the rate label beside it.
Both rows now key off the card's own width like the budget grids — two
columns from 14.5rem, stacking full-width below that (~186px fields at
768px, ~113px at 820px, ~187px at 1024px, ~315px at 1280px) — and the
selects fill their column and truncate instead of overflowing it.

### Flicking the QBank tracker sheet away now throws it off-screen

The tracker preview sheet (and the session-history sheet, which shares the
same surface) tracked a swipe at 0.7× finger speed over the whole drag, and
on release it snapped back to rest, sat there for a few frames, then faded
out instead of leaving in the direction it was thrown. The sheet now follows
the finger 1:1, resisting only past its bounds, and a committed flick flies
out along the drag direction carrying the finger's release velocity — and
can be caught mid-exit and dragged back. Reduced-motion exits are instant.

### The proximity sidebar respects keyboard, touch and reduced motion

The proximity explanation sidebar's manual toggle now pins the panel open or
folded until it is pressed again, instead of the pointer undoing it a moment
later. Tabbing onto the folded rail no longer opens the panel and drops focus
to the page body — the rail opens on Enter/click and hands focus to the footer
toggle — and the panel no longer folds (and inerts) while keyboard focus is
inside it. Touch and pen moves on hybrid devices no longer trigger the
mouse-proximity fold, the reveal jumps instantly when animations are off or
the OS asks for reduced motion (the spring ignored both), the rail button
buzzes once instead of twice, and both toggle buttons report `aria-expanded`.

### The proximity explanation sidebar opens and folds again

With the opt-in proximity sidebar on, the explanation column sat at its 36px
rail no matter where the pointer went; only the manual toggle opened it. The
column is a framer-motion component, which hydrates an external ref only
from the ref it mounts with — the ref was passed conditionally on the
setting, so the ref object that appeared when the setting flipped on was
never assigned and the proximity hook read a null column forever. The ref is
now passed unconditionally. The pointer listener also moved from the split
element to the window: a pointer leaving for the question navigator or the
header never crosses the split again, so the panel could open but never fold.

### AI budget fields no longer clip at tablet width

The spending-cap and voice-budget grids in Admin → Settings → AI went to
three columns at `sm`, but the card sits inside two sidebars, so at 820px
each field was ~72px wide and its value was cut off. Both cards are now
containers and their grids key off the card's own width — two columns
from 14.5rem, three from 22.5rem, the widths at which a field reaches
~110px — so no viewport width, sidebar state included, squeezes a field
below that.

### Documentation catches up with the native app and the i18n split

The Worker and email-relay READMEs still sent operators to the Tauri admin
app that 0.6.0 removed; they now point at the native Instance Manager for
what it actually does — Run & Publish → Deploy for an existing instance,
and a local-only check under Cloud services → Email. The Instance
Generator's pipeline is not wired up yet, so provisioning a new instance
and publishing the email relay stay manual, and the READMEs say so.
`docs/environment.md` no longer credits Tauri with writing
`public/osler.config.json`. AGENTS.md and the contributing guide named a
single `i18n.ts` dictionary that no longer exists; both now name the flat
key→string dictionaries in `src/lib/osler/i18n/en.ts` and `ar.ts`
(walkthrough strings in `en-walkthrough.ts` / `ar-walkthrough.ts`). The
restore rehearsal's expected output was refreshed from a real run against
the current schema (43 migrations, 64 tables, 76 indexes).

### Folder icons: a curated set, assigned by an admin or an agent

A folder and the packs inside it shared one card layout and one glyph, so a
subject folder and the questions under it were hard to tell apart at a glance.
Folders now carry an icon from a curated set of 45 semantic names (`heart-pulse`,
`pill`, `graduation-cap`, ...), picked in the Content Studio or assigned over MCP
with `set_folder_icon`. The set is closed: no uploads, and an icon the set lacks
is a change to the set, not a sticker on one folder.

- The name is the API. `list_folder_icons` returns every name with what it means
  so an agent picks by meaning, never by position; `icon-17` would be a lottery.
- Stored in the instance config's `folderIcons` map (same key shape as
  `contentOrder`) and stamped onto the manifest node, which is how the student
  app, the library and the studio all render it. Clearing an icon deletes the
  node field rather than writing an empty one.
- The shapes deliberately avoid the engine icons a pack already uses, so a
  folder can never read as a pack.

### A disabled engine stays disabled when the Worker cannot answer

The engine switches live in the Worker; `public/osler.config.json` is a build input
that is baked into the bundle and stripped from `out/`, so it cannot be updated on a
deployed instance and every engine in it reads `enabled: true`. When `GET /v1/config`
failed - a timeout, a 5xx, an offline boot - the app used that baked copy, the engine
gate opened, and the content loader fell back to bundled `/osler-content/` packs. A
student could reach OSCE on an instance whose owner had removed it.

This is the load-bearing half of the feature, not a hardening nicety: without a
remembered overlay, "remove OSCE" is a request the product honours only while the
network is up.

- The last live overlay is remembered in localStorage (`osler-config-overlay:v1`)
  and preferred over the baked copy whenever the live fetch fails.
- No expiry, deliberately: a stale overlay can only be wrong in the direction of
  showing something that was later disabled, which is the direction this prevents.
- A fresh profile has no overlay and starts on the baked copy, which is correct.
- Two browser flows cover both directions: offline with the overlay saying off must
  refuse the route, and a Worker answering "on" over a stale "off" must win.

### The content edge cache stores, and a replaced figure leaves it

`/v1/content` and the manifest route answered every cacheable response with
`Cache-Control: private` and then handed that same response to `cache.put`, which
refuses a private response (a 413 that resolves as an unhandled `undefined`). So
nothing was ever stored: every content image, pack file and manifest was an R2 read
plus a Worker invocation on every request, while the comments above them described
edge hits. `/v1/content-version` was the one route that said `public`, and it was
the one route whose cache worked.

The stored copy now says `public` and the copy a browser receives says `private`
again, on the same TTL; a hit re-stamps the CORS origin, because the entry was keyed
on the path. 404s are deliberately not cached: a path uploaded a second later would
404 for the negative TTL, and thirty seconds of R2 reads is cheaper than that ticket.

The mechanism was working; what kept it honest was missing. The asset cache key drops
`?v=` (only JSON and markdown keep it) and nothing purged an asset path, so storage
without a purge would have served a stale figure behind a client that believed its
new version stamp. `purgeAssetEdges` now runs first in `propagateContentWrite` and
covers every asset a publish rewrote, evicting both the request's cohort and the
default cohort, and logging an error rather than swallowing a failure — a silent
purge failure is a stale medical figure with no signal anywhere. An rclone write
never touches the Worker, so nothing in the Worker can purge for it; that is named
in the code next to the purge.

### The pixel ceiling reaches the rclone door

rclone uploads land in `content-files/` and are adopted afterwards, so the
operator-driven door had no probe at all: a pack whose image declares gigapixels
was adopted and served with nobody in the loop. Adoption now reads each sibling
image's header (a 64-byte prefix get, never the body) before it writes anything,
and refuses the pack by name when one breaks the same 12,000 px / 40 MP ceiling
the other doors apply. Nothing is adopted, so there is no half-working copy to
clean up; adoption is idempotent, so fixing the image and re-running finishes it.
A probe that runs out of request budget skips the insert instead of adopting
unchecked.

### An image stored as-is says how big it is

The MCP door refuses the absurd now, but a legal 12 MP phone photo was still
stored exactly as it arrived and the author was told nothing — the first sign of
it was a slow page. `stage_upload` and `upload_asset` now report the image's real
dimensions and, past 2560 px on the long side or 4 MP, a sentence saying it was
stored as-is and is worth resizing first. Advisory only: nothing new refuses, and
nothing resizes.

### Exam images are held at the edge, after the ticket check

One exam figure cost one R2 read per student per ten minutes: the route answered
`private, max-age=600` with no edge copy, so a hall of fifty students reading thirty
figures was 1,500 reads of the same thirty objects. The bytes are identical for every
student of an exam, so the response is now stored in the Cache API under a key that
drops `?t=` - and the ticket and attempt checks still run first, on every request, hit
or miss. A cache entry is a copy of bytes an authorized request already earned, never
a way around the check; the tests pin both halves, including that a warm entry answers
401 to a bad ticket.

The stored copy had to say `public`: `cache.put` refuses a `Cache-Control: private`
response (a 413, resolved as an unhandled `undefined`), which is why the browser copy
keeps `private` and the edge copy carries `public, max-age=600` on the same window.

### The pixel ceiling reaches the MCP and bundle-import doors

`image-probe.ts` refused an image whose header declares gigapixels at the admin
editor's upload route and nowhere else, so `stage_upload`, `upload_asset`,
`import_content_packs` and the content-studio bundle import stored the same bytes and
let every reader's browser try to decode them. The probe now runs where those bytes
land: staging, the MCP asset resolver (which both asset tools go through), and the
HTTP import writer. Same 12,000 px / 40 MP limits, header-only, no resize and no
re-encode, so a legal image is stored exactly as it arrived; a refusal is an
`ImageTooLargeError` and answers 400 rather than 500.

### The instance config is no longer public

`GET /v1/config` returned the whole admin config document to anyone,
unauthenticated. The filter in front of it was a **denylist** — `worker.cohorts`,
`worker.billing.paidPacks` and plan `packIds` were excluded one by one — so
every admin-only key was public until somebody remembered to exclude it, and the
deployed instance published `worker.paidPlan`. `GET /osler.config.json` served
the same document from the web root on every instance.

- `cloudflare/worker/src/public-config-fields.ts` is now the single allowlist
  (site, engines, themes, defaults, cloud, `email.enabled`, curriculum,
  contentOrder). The Worker's `/v1/config` and the frontend build both read it;
  anything not named there — `worker`, `wizard`, `$comment`, and every section
  added later — stays on the server.
- The site serves no config file: the projection is baked into the bundle as
  `NEXT_PUBLIC_OSLER_CONFIG`, and `scripts/strip-public-config.mjs` deletes
  `out/osler.config.json` after the export. `check-deploy.mjs` fails if it comes
  back.
- Engine toggles are enforced on the server: `/v1/content` and
  `/v1/content-manifests` answer 404 for a category whose engines are all off.
- New **Admin → Settings → Sections** card switches each engine on or off and
  renames its label for students, live, with no rebuild. Disabling keeps the
  content.
- Fixed: the Learn hub memoized its module list with `useMemo(..., [])`, so a
  config change never reached it without a remount.
- The config invariant is checked on the deploy path, not in a doc:
  `scripts/check-built-config.mjs` asserts the artifact carries the baked public
  config and no `osler.config.json`, and both `deploy:pages` and `deploy:worker`
  call it before uploading. The worker-only path had no config guard at all.
- The service worker no longer has a stale-while-revalidate route for
  `/osler.config.json`, so an installed PWA cannot resurrect a cached copy of a
  document that is no longer served.

> **Read this section as a running list, not as a description of the tree.** It
> accumulated entries over many months and has not been re-verified line by line
> against the current code. The authoritative, per-area account of everything
> between `main` and `dev` is [`docs/updates/`](updates/README.md), which is
> checked against the commits it names. Two entries below are known to be
> superseded and are marked as such.

### Accessibility and UI polish

A batch-by-batch pass over the merged audit's UI/UX, accessibility and RTL
findings. Each batch is one coherent area and landed with its own verification
(`tsc --noEmit`, `eslint` on the touched files, the repo audit scripts).

- **Batch 1 — colour and contrast (DS-01, DS-02, DS-05).** The active-chip
  idiom `bg-primary/10 text-primary` labelled small text with a *fill* token:
  3.43:1 in the default dark theme and below 4.5:1 in three palettes. Every
  label on a primary tint now reads `text-primary-bright` (82 class strings
  across 42 files; icon-only tiles keep `--primary`, where the glyph owes 3:1).
  `crimson-ed`, `midnight`, `warm-sand` and `sky-blue-light` gained or raised a
  `primaryBright` so the label token clears 4.5:1 on its own tint in all 16
  themes, `audit:colors` now *asserts* that pair (672 checks, 0 failures)
  instead of only reporting it, the active bottom-tab label uses the same
  token, and the UrWorld time-up header paints `var(--destructive)` instead of
  the literal `#ee5766`.
- **Batch 2 — answer choices (A11Y-01, A11Y-18).** The core interaction of the
  question bank was a row of anonymous buttons: no radio semantics, and
  correctness conveyed only by colour and an icon. The choices are now a
  `role="radiogroup"` named by the "Select one answer" caption, each option a
  `role="radio"` with `aria-checked`, each revealing Correct answer / Your
  answer, incorrect / Not selected in `sr-only` text after submit, with the
  result announced once through `role="status"`. Up/Down move between choices;
  Left/Right stay previous/next question. Eliminating an option was mouse- and
  long-press-only: a new `qbank.strike` binding (default `X`) strikes the
  focused choice and appears in the shortcuts sheet and Settings → Keyboard.
- **Batch 3 — accessible names (A11Y-02).** Sixteen icon-only buttons had no
  accessible name (AI send, camera close/capture/switch, the shortcuts-sheet
  close, five structured-editor remove buttons, the notes tag remove, two OSCE
  image thumbnails). All are labelled in English and Arabic, and a new
  `npm run audit:icon-buttons` gate (wired into `prebuild`) fails on any
  icon-only button without `aria-label`/`aria-labelledby`/`title`/`sr-only`.
- **Batch 4 — dialogs (A11Y-03, A11Y-04).** The camera capture overlay was a
  bare `div`: focus stayed behind it and Tab walked into the page underneath.
  It is now `role="dialog"` + `aria-modal`, named by its heading, takes focus on
  open, traps Tab, closes on Escape and restores focus. The admin image
  lightbox — the only `DialogContent` in the app with no title — gains a
  `sr-only` `DialogTitle` and named zoom buttons.
- **Batch 5 — shell navigation (A11Y-17, A11Y-07).** A focus-visible "Skip to
  main content" link is the shell's first focusable element, and a view change
  moves focus to `<main>` so a screen reader lands on the new screen instead of
  staying on the nav button.
- **Batch 8 — navigation semantics (A11Y-05, A11Y-06).** The mobile tab bar
  declared `role="tablist"`/`role="tab"`/`aria-selected` on four route changes
  with no tabpanel, no `aria-controls` and no arrow-key model, so screen readers
  announced "tab 1 of 4" and invited keys that do nothing; it is a plain `<nav>`
  with `aria-current="page"` on the active item. The desktop nav items were
  `<button onClick={navigate}>`: they are `<Link>`s now, with `aria-current`
  and the click still routed through `navigate()` so the view transition runs,
  which restores open-in-new-tab, copy-link and hover-to-see-URL.
- **Batch 7 — forms (A11Y-09, A11Y-10, A11Y-14, A11Y-16).** The
  change-password fields gain `id`/`htmlFor`, `name` and the `autoComplete`
  values password managers look for; the reset-all confirmation input gets a
  real label association and a described-by hint; the AI and OSCE composers are
  named by `aria-label` instead of a placeholder that vanishes on typing; and
  the login form keeps one `autoFocus` per view, so registering lands on the
  email field rather than the username field it used to lose to.
- **Batch 6 — states (UX-05).** A failed article fetch in the Library collapsed
  to an empty reader with no message and no retry. It now renders the shared
  `ContentUnavailableState` with a working retry on both the desktop pane and
  the mobile subpage.

### Accessibility and UI polish, round 2

The same batched loop run again against the merged tree (the reviewed patches,
the AUTH-03 work and the PDF-import feature). Same rules: one coherent area per
batch, verified before the next one, `tsc --noEmit`, `eslint` on the touched
files and the repo audit scripts.

- **Batch 1 — document language and direction (A11Y-08, RTL-01).** For a static
  export the shipped HTML says `lang="en"` and carries no direction at all, so
  the attribute only existed once JavaScript had run. `<html>` now ships
  `dir="ltr"`, and the boot gate reads `localStorage` for the UI language and
  sets `lang`, `dir` and the `osler-ar` class before it paints — so a user whose
  bundle never loads no longer meets Arabic copy laid out left-to-right inside a
  document that claims to be English.
- **Batch 2 — touch targets (A11Y-11, A11Y-15).** The Notes folder menu (the
  only way to rename, move or delete a folder) and the Mermaid block's delete
  button were `opacity-0` until hover: on a phone they were invisible but still
  tappable. A new `.osler-hover-reveal` pair shows them at rest under
  `@media (hover: none)` and gives them a 2.25rem hit area. The image lightbox's
  three zoom buttons went from 24px with 2px gaps to 36px with 8px gaps, which
  is what WCAG 2.5.8 asks for when targets sit that close together.
- **Batch 3 — HTML article direction (RTL-02).** A standalone HTML article goes
  into `<iframe srcDoc>`, and the iframe element's own `dir`/`lang` do not reach
  the document inside it, so its direction came from the file. The root element
  inside `srcDoc` now carries `lang` and `dir`: the document's own attributes win
  (they describe the body), the article's metadata fills the gaps, and a bare
  fragment is left untouched. `.html` articles also stopped hardcoding `lang:
  "en"` and take the content node's language, and the new-article template in the
  admin editor emits `<html lang="ar" dir="rtl">` when the article is Arabic.
- **Batch 4 — bidi isolation (RTL-03).** A Latin filename or a number dropped
  into an Arabic sentence can reorder the punctuation around it. `translate()`
  gained an `isolate` option that wraps each substituted value in U+2068/U+2069
  — the character-level form of `<bdi>` — and the on-screen `t()` turns it on.
  It is deliberately off inside `translate()` itself, because PDF text binds to
  it directly and the embedded font has no glyph for the isolate characters.
  Three places that rendered a note attachment's filename as a bare text node
  now wrap it in `<bdi>`.
- **Batch 5 — sign-in validation (UX-01).** The form relied on native
  `required`/`minLength`, so an Arabic-UI user who submitted an empty form got a
  browser-chrome bubble in the browser's language. It is `noValidate` now and
  validates in the app: username, email (format-checked), password (with the
  existing strength rule) and confirm-password each report under their own field
  with `role="alert"`, `aria-invalid` and `aria-describedby`, and focus moves to
  the first offending control. The two checks that used to raise a form-level
  error moved into those messages, so nothing is said twice.
- **Batch 6 — type floor (DS-03).** 11px was the size for metadata, badges,
  timestamps and status text — 605 sites, 8.25pt, and smaller still in Arabic,
  where Cairo's x-height sits below the Latin faces. A new `--text-2xs` token
  (0.75rem) replaces every one of them, plus the three hand-written `font-size:
  11px` rules. Sub-11px now survives only in four decorative spots. The token is
  the single revert point.

### Accessibility and UI polish, round 3

Run against the round-2 output, so the tree stays linear.

- **Batch 1 - Space and a missing title (A11Y-12, A11Y-13).** The folder
  rename-confirm control answered Enter but not Space, which a native button
  honours; it answers both now. (It stays a span on purpose: its click target is
  the row wrapper, and a button inside a button is not valid HTML, so making it a
  real button means moving the row's handler off the wrapper.) The Invidious
  embed was the only one of the app's iframes without a `title`; it now carries
  the video's.
- **Batch 2 - the answer grid's device floor (UX-08).** Two-column choices were
  decided by canvas text measurement alone, which can say "two columns fit" on a
  360px phone where each option gets about 150px: enough for "Norwegian", not for
  "Left circumflex artery", and the measurement stack is not always the stack
  that renders. Below 380px the grid is single column whatever the measurement
  says.
- **Batch 3 - the clear-progress confirmation (UX-13).** The trigger was
  replaced in place by a confirm/cancel pair, so focus fell back to `<body>`,
  Escape did nothing and nothing announced the confirmation. Focus now moves to
  the confirm button (described by the question), Escape cancels, and focus
  returns to the trigger on cancel.
- **Batch 4 - ending an OSCE station (UX-11).** The station action sat below the
  composer, which is the first thing the on-screen keyboard pushes off a phone.
  It moved into the station header, which never scrolls and is never covered.
- **Batch 5 - digits (RTL-04).** Counters, timers and scores were already
  Western; Arabic dates were not, because `toLocaleDateString("ar")` renders
  Eastern Arabic digits. Arabic dates now use `ar-EG-u-nu-latn`
  (`AR_DATE_LOCALE`), so a date reads like the badge next to it and like the PDF
  exporter. The decision is written down in `docs/numerals.md`, including what to
  change if it is ever reversed.
- **Batch 6 - one toast system (DS-04).** `src/components/ui/sonner.tsx` was a
  second toast stack that nothing imported, next to the Radix toaster 60 files
  use. The wrapper and the `sonner` dependency are gone. `package-lock.json`
  changes only by that removal plus one nested `nanoid` entry npm normalised.
- **Batch 7 - the local profile is not a demo (UX-02, UX-10).** The sign-in note
  called a real local account "demo mode", which reads as "your data is
  temporary"; it now says the progress is stored on this device only, and the
  password placeholder says "local mode". The first flashcard of a session
  teaches its keys on the hint strip (desktop only - a phone has no Space bar).
- **Batch 8 - the simulated patient (UX-12).** Nothing outside the roleplay said
  the patient is a model. The station brief now carries one line: the patient is
  simulated by AI, the content is training material, not clinical advice.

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

- **Exam mode — proctored, server-graded exams as a first-class content type** — a new `exam` content type and a scheduling layer around it. An exam pack is authored like a quiz pack (flat MCQs, same images convention) in the Content Studio, but it is **never published to the public content routes**: the answer key, tags and explanations live only in the pack's draft slot, which the new `/v1/exams/*` endpoints read server-side (D1 migration `0017_exams.sql` adds `exams` + `exam_attempts`). Students start an attempt from the **Exams** tab in the QBank hub (the `/exams` route remains as the deep-link landing for notifications, tracker result cards and search): the server hands back sanitized questions (no `correct`, no explanation, no tags) plus a short-lived HMAC **asset ticket** so pack images stream through `/v1/exams/:id/assets/*` without ever exposing the key. The runner is a dedicated surface (not the QBank QuizView): unpauseable server-issued deadline with clock-skew correction, per-attempt seeded question order, flagging + navigator grid, wake-lock, 20s-throttled answer autosave, auto-submit at 0:00, and a reload guard. All scoring happens on the Worker — at submit, or from the last autosaved progress when the deadline passes (cron sweep grades abandoned attempts). The admin chooses per exam: single try vs multiple tries (with optional max), availability window, **release policy** (grades visible immediately on submit, or released later — students get a notification-center alert and a realtime poke, and released results surface in the exams hub *and* a new "Exam results" card in the QBank tracker), what students see after release (full per-question review with explanations, or score only), passing mark, and shuffling. The new `/admin/exams` panel (admin only) is the scores console: who tried, how many attempts (incl. still-writing), per-attempt scores and time, per-question right/wrong/skipped with success-rate bars, one-attempt drill-in, and CSV export. **Converting an exam back to normal practice material is one action**: `Convert & publish` rewrites the pack to a quiz/bank draft and pushes it through the standard publish flow into the student QBank; released results stay readable. The worker refuses to `publish`/`approve` exam-type packs directly (answer-key leak), the admin content type allowlists (create/import/adopt/MCP) accept `exam`, and the QBank family gained an `exam` engine entry (icon/meta/i18n, `EngineType`) without joining the student manifests or the search index.
- **Exam mode v2 — mixed question types (written / EMQ / passage), manual grading, scheduled release, gradebook & emails** — exams grow from MCQ-only to the full QBank item vocabulary (D1 migration `0018_exams_v2.sql`). An exam pack may now mix: **MCQ** (single best answer), **EMQ** (extended matching — one theme, a shared option list, one stem at a time), **passage** (case vignette panel above the question) and **written** (free-text answer, server-capped, with live word count in the runner — the rubric and model answer never leave the server). The runner keeps the QBank QuizView's rendering language (markdown stems, image lightbox, flagging, navigator grid) while remaining a separate proctored contract where nothing client-side ever sees an answer key. Attempts carrying written answers flip to `grading_status = 'pending'` at submit and score *provisionally* (auto-graded part only); the new **grading queue** in `/admin/exams` lists every pending written answer with the student's response, the model answer and rubric side by side, a 0–100 score input and a feedback note — saving re-computes the attempt, and the queue drains per admin with `graded_by`/`graded_at` audit fields. Students see "Being graded" on provisional attempts and the teacher's feedback next to their answer once grading lands. **Scheduled release**: `release_at` (optional, per exam) lets the hourly cron flip grades out automatically at the chosen instant — manual release still works and wins if it happens first; **email on release** (`notify_email`, default on) sends a branded "results are out" email through the existing Gmail-relay/Resend dispatch to every participant with a verified address (scores are deliberately kept out of the email body; the button deep-links to the student's own results page). The scores console gains an "Awaiting grading" tile, a per-question **Type** column, and a cross-exam **Gradebook CSV** export (`/v1/admin/exams/gradebook.csv` — one row per attempt: exam, student, attempt #, status, grading status, score, pass/fail, submitted/graded timestamps) alongside the existing per-exam CSV. Per-question aggregates moved into a precomputed `exam_question_stats` table maintained **incrementally at grading time** (one D1 batch per attempt), so the admin panel reads a small indexed table instead of inflating and re-grading every attempt's results blob on each view — the item success rate (`score_sum / attempts`) now covers every item type, written included.
- **Exam mode v3 — dedicated exams database, free-tier efficiency, batched release email, LLM-assisted written grading & admin-panel integration** — exams run exclusively on a dedicated `EXAMS_DB` D1 binding (created and migrated by `npm run db:migrate:exams`, provisioned automatically by `npm run cloudflare:init`) which routes every `exams` / `exam_attempts` / `exam_question_stats` query through `examDb(env)` — hall-burst autosaves, deadline sweeps and scores panels stop touching the core database's quota and latency path, and exam data gets its own 500 MB free-tier storage ceiling (migrations-exams/0001; since v4 there is **no core-DB fallback** — the binding is required, every exam route answers 503 without it, and the frontend hides exams behind the `engines.exam` config flag). No cross-database JOINs exist (D1 cannot do them): usernames/emails resolve from core `users` through chunked `IN()` lookups, and the exams schema drops the users foreign keys accordingly. An empty dedicated exams DB **self-heals** its schema once per isolate instead of 500ing. **Free-tier efficiency pass**: the autosave hot path is now a single conditional UPDATE (ownership, status and deadline in the WHERE clause — one write row per save, no preceding read); attempt start no longer issues a redundant `exams`-row UPDATE nor a re-SELECT of the attempt it just inserted; submit/grading build their response rows in memory; and the admin exam list computes its six aggregates in one `GROUP BY` pass instead of six correlated subqueries per exam. New partial indexes cover the deadline sweep and the one-live-attempt invariant. **Release email fan-out is batched**: the Gmail relay worker gains `POST /batch` — up to 50 messages over ONE SMTP session (one socket, one AUTH, per-message RSET/reconnect recovery) — and the main worker's `sendEmailBatch` chunks a release into one subrequest per 50 relay messages (or one Resend `/emails/batch` call per 100), so a 500-student release no longer silently dies past Workers Free's ~50-subrequest cap; delivery of each message is still logged individually via one D1 batch per chunk. **Server-side written-grading export/import** for patch grading with an LLM or a teaching assistant: `GET /v1/admin/exams/grading/export` downloads every pending written answer as a self-documenting JSON file (prompt, model answer, rubric, word limit, the student's answer, and the exact import contract), and `POST /v1/admin/exams/grading/import` validates and applies `{grades: [{attemptId, questionId, score 0–100, feedback?}]}` through the *same* scoring path as the manual queue (recomputed verdicts, incremental per-question stats, immediate-release flip when an exam's last written item settles), reporting per-attempt errors without failing the batch. The grading-queue panel gained *Export for grading* / *Import grades* buttons with a file-pick dialog. **Admin panel integration**: the dashboard KPI row adds an *Active exams* tile (with an "awaiting grading" footer), the user-detail view lists a student's latest exam attempts (status, grading state, score, release state), quick actions and the command palette link to Exams, and the audit log recognizes the eleven exam actions (filter + label + color, EN/AR).
- **Exams folded into the QBank hub** — the student Exams surface stops being a top-level nav entry: it is now a 4th tab in the QBank hub's underline tab strip (Content / Custom / Tracker / **Exams**, `HomeTab` gains `"exams"`; the tab state round-trips through `osler_qbank_initial_tab` like the others). `ExamsView` gained an `embedded` variant (drops its page subtitle and outer page padding; keeps its refresh affordance) rendered inside the hub's content panel, the desktop navbar and mobile tab bar drop their Exams entries (they highlight QBank on `/exams/` instead), and the hub view counts as the `qbank` slide-transition group. The wide-content `max-w-6xl` inner hosts the exams panels. Nothing about the exam contract changed — the `/exams/` route remains the deep-link landing for notification-center alerts, tracker result cards and search results, so older links, emails and saved shortcuts keep working.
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
- **Hourly cron trigger** — `[triggers] crons = ["0 * * * *", "17 3 * * *"]` in `wrangler.toml` runs the `scheduled` handler hourly to prune expired sessions, OAuth states, handoffs, reset tokens, and audit-log entries older than 1 year, plus a daily 03:17 rollup that refreshes the question-stats cache and advances the question-quality backfill.
- **Audit log retention** — entries are pruned after 1 year (365 days) by the cron handler.
- **D1 migration `0004_security_indexes.sql`** — adds indexes for session enumeration, audit-log reads by actor, and per-user content listing.
- **Comprehensive docs** — new files in `docs/`: `hosting.md`, `forking.md`, `security.md`, `admin-guide.md`, `api-reference.md`, `troubleshooting.md`, `environment.md`, `deployment.md`, `contributing.md`, `desktop-app.md`. Updated `cloudflare-backend.md` to reference the new docs.
- **Root-level `SECURITY.md`** — responsible disclosure policy.
- **Root-level `CHANGELOG.md`** — this file.
- **i18n strings** — English and Arabic translations added for the audit log page (nav, table headers, action filter labels).

### Changed

- **Tauri admin is now purely an instance generator & manager** *(superseded: the Tauri app was removed in 0.6.0 and replaced by the native Instance Manager in `native-instance-manager/`; see [`docs/desktop-app.md`](desktop-app.md))* — the Content Studio (CMS) was removed (views, entrypoint, EasyMDE/Mermaid editors, manifest/validate Rust modules). The 5-step Instance Generator is now a full A-to-Z assisted setup: the Cloudflare pipeline provisions D1/R2/Worker/Pages with `JWT_SECRET` and patches `cloud.apiUrl`, optional **Google Sign-In** credentials are collected in the wizard and written to the Worker as secrets (the exact Authorized redirect URI is shown for the Google Cloud Console), the Ready step adds a backend **health check** and **first-admin promotion** (new `setup_*` Tauri commands). The desktop app no longer edits content.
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
