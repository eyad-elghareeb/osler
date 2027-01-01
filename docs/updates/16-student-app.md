# The student app

Commits are named per item. This file is the student-facing half; storage and sync
are in [`18-storage-and-sync.md`](./18-storage-and-sync.md), and the two new
screens (Cram, NBME) start here.

## Two new modes

**Cram** (`9d0801c1`, `1ef7a7ac`, `14c68941`). A list of the questions worth reading
again, one row per question: stem, correct option, one line of why. The rules are
pure and tested (24 checks via `test:cram`, wired into `prebuild`):

- a single answer uses `correct`, a multi-select uses `correctOptions`, an
  out-of-range index is dropped rather than rendered as a letter that does not
  exist, and no answer stays empty instead of inventing option A;
- `oneLineWhy` takes the first sentence, capped on a word boundary with an ellipsis
  so a cut line never reads as a complete one, and an abbreviation ("e.g.") does not
  end a sentence;
- grouping is by topic (alphabetical, stable) or by what the student got wrong, so
  one screen serves both "read this topic" and "drill what I keep missing";
- `j`/`k` and the arrows step with wrapping, Home/End jump, and the highlighted row
  scrolls itself into view.

The "what I got wrong" flag comes from local progress records, so it needs no
network and no new storage. A pack whose content failed to load is counted and
reported instead of silently missing from the list. Cram is in the top bar.

**NBME mode** (`acd04b81` onward, ~15 commits). A reproduction of the NBME exam
interface, built from live captures: the item/block box, the pager, the four tool
icons, a 104px status panel with the captured legend, a 44px bottom bar with both
timers, the stem column at 56vw, and one bordered option group whose rows are
39.39px with the strike control at the row's right edge.

- Block flow rules are pure functions: which block a question belongs to, when a
  block is ready to submit, and when an answer may be revealed (only after its
  block is submitted).
- The skin lives in a CSS module and a route **outside** the `(app)` group, so it
  cannot restyle the app and the app's chrome cannot sit on top of it.
- Keyboard answering and navigation (letters, arrows, F to mark) are ignored inside
  a field or while a dialog or the menu is open.
- Settings menu with live zoom (100-200%) and theme, Help that says what the
  keyboard does, Escape closing dialogs in order, and a block review.
- Deliberate deviations, recorded in `plugins/urworld/NBME-SKIN.md`: one page instead of the
  eight-iframe frameset; the narrow layout keeps the panel and drops the tool
  labels; option rows use `min-height` because the bundled `Arial_for_NBME` is
  narrower than anything available in CI and a long option wraps; the result
  summary has no dark variant, because the capture does not show one and inventing
  one turned white text onto a white page.
- Two behaviours the reference does not settle, chosen and written down: ending a
  block with nothing unanswered goes straight to the summary, and the summary's
  numbers come from the caller because grading stays in the exam engine.

## Reading

- **Library PDFs, EPUBs and PDF-shelf files were 401ing** (`f664bdf9`) on any cloud
  instance. `libraryBaseUrl()` carries no credential by design (it is a directory
  prefix), and pdf.js and the book reader fetch the URL with no headers. Both now go
  through one helper that adds the credential after the path is built, and article
  images in markdown resolve through it too.
- **A saved epub place resumes only while its section exists** (`19c801cd`). A
  republished book keeps its file key, so a stored CFI can still resolve while
  pointing at a different chapter. The position now records its section href, a
  legacy record still resumes on its CFI alone, and a position whose section is gone
  is cleared with a toast instead of opening somewhere the student never read.
- **A shared video link that opens nothing now says so** (`bec9dde9`). Before, a
  rejected list load or an index without that id landed the visitor on the hub with
  nothing said.
- **PDF import parses on the Worker first** (`018fe05e`), with the hand-written
  browser reader as the fallback on any answer that is not clean text, so a scanned
  or oversized file still imports the way it did. The route has its own auth check,
  a 20 MB cap, a 400-page clamp and a 30-per-window rate bucket.

## Downloads and updates

- **A download that goes silent fails retryably** (`2c63a307`). iOS kills a worker
  under memory pressure, and a killed worker sends nothing, so the pack sat on
  "downloading" with its button disabled until reload. A pure state machine plus a
  watchdog: silence for 60s marks the attempt failed and re-enables the action, it
  never sets "downloaded", every progress message re-arms the timer, and a result
  that arrives after the watchdog fired wins, because the worker knows what it
  stored. Bytes that did land stay put, so a retry resumes.
- **The "a deploy landed" prompt gets one more chance** (`45f2d167`). The rules now
  live in `app-update-tracker.ts`: a first build id on a cold load is the build we
  are running, a different one prompts, a newer one prompts again, and the tab
  becoming visible re-shows that prompt **once** per build id. No persistent banner.

## Resume and progress

- **A timed qbank session with no stored deadline no longer resumes as untimed**
  (`5f0c02b4`). The gate is one pure decision (id, not completed, not a review, has
  questions, under a week old) and reports `timerLost`; the runner resumes the
  attempt, because the answers are real, and says the clock is gone instead of
  inventing a deadline.
- **A two-device flashcard review can no longer make the count go backwards**
  (`44907c14`): `reviewCount` and `correctCount` merge as max, not sum, on both the
  client and the worker. Max rather than sum on purpose: adding them would invent a
  review neither device recorded.
- **Tracker cards stranded by a board deleted elsewhere are re-homed**
  (`9670720b`): the board's tombstone wins, the newer card did not, and the card
  ended up live with a `boardId` nothing rendered, so it was invisible on every
  board while still syncing. The repair moves them into the first live board,
  creating the seed board when there is none, with a fresh `updatedAt` so the move
  syncs, and the page says so once.
- **Notes**: the losing text of a two-device edit is kept as its own note
  (`f3c59ff6`), and an open editor stops writing when the note changed underneath it
  (`b51e320e`), offering both choices instead of overwriting.

## The honesty pass

A long series of fixes with one theme: a failed read must never render as an empty
one, and a failed write must never render as a saved one. The ones a student sees:

- the dashboard's content read (`c76adb90`), the exam pull (`e50c8190`), the PDF
  shelf count (`858b5020`), the downloads tree (`c18b31ba`), the marks lists
  (`fa77764d`), a note that could not be created (`3067af24`), the reader's
  bookmark toggle (`3687adf9`), the daily goal (`cad3e8ab`), the preferences that
  storage refuses (`ee99c088`), the AI key form (`ba6309dd`), clearing progress and
  resetting a deck (`e8d5f20c`, `c6601320`), and the sync status that said "Synced"
  while a kind was quarantined (`a2f1261b`).

The rule they share is stated in the commits: the write may stay best-effort, the
claim may not.

## Sign-in and settings

- **A credential submit always reaches the instance** (`df178642`). A submit that
  landed before the async "does this instance have cloud accounts" check came back
  took the local path: it accepted the username and password, wrote a name-only
  session, and dropped the student on a dashboard saying welcome back without ever
  calling `/v1/auth/login`. On an exam app that is the difference between a result
  that counts and one that does not.
- **"Could not confirm" instead of implying a sign-out** (`94445b69`): a network
  failure used to render as "your session is gone".
- **`/settings?section=` accepts every real pane** (`9bb1bfc4`): the allowlist had
  drifted from the catalog, so `sessions`, `aiKeys`, `agents` and `flashcards`
  redirected to Account. It now derives from `SECTIONS`, and a test holds the union,
  the catalog and the route to one set of ids.
- **Revoking an API token cannot fire twice** (`fca6d50b`), and "sign out all other
  devices" no longer signs this one out (see
  [`03-security-hardening.md`](./03-security-hardening.md)).

## Arabic, numbers and accessibility

- Dates follow the UI language, not the device (`8aa888ee`, `15520c9f`), including
  admin dates and relative times; percentages go through `formatNumber`
  (`756a2b8a`); the library's reading time reads in the UI language and its Arabic
  string was malformed (`ae57a03f`); key chords read in Arabic instead of an English
  "then" (`da12c64a`); a dictionary that lands after the first render now reaches
  the screen (`e9d894df`); the Gemini and assistant model pickers speak Arabic
  (`7a38f77b`, `c76c5103`); OSCE station headings and the Add choice button read in
  the UI language (`ae5ce999`).
- Answer choices are a `role="radiogroup"` named by the "Select one answer"
  caption, with correctness no longer conveyed by colour alone. The NBME End Block
  warning traps focus through the shared `useModalFocus` hook.
- The active-chip idiom used a fill token for small text (3.43:1 in the default dark
  theme); every label on a primary tint now uses `text-primary-bright`, and
  `audit:colors` asserts the pair across all 16 themes (672 checks) instead of only
  reporting it.

## One route that is not reachable by clicking

NBME's review screen is reachable at `?demo=review` only, and `plugins/urworld/NBME-SKIN.md`
records that. It is a demo state, not a normal visit.
