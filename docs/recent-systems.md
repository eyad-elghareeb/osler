# Recent systems (dev)

What landed on `dev` in the December 2026 polish rounds, where it lives in
the code, and what is still unproven. Each section names its canonical
deeper document where one exists; this page is the map, not a replacement.

## Reviewer round 10: sync-merge write amplification

Every sync pull rewrote the student's whole notes store. A pull hands back
fresh objects for notes already held verbatim, the equal-timestamp tie-break
in `mergeNotesWithConflicts` (`src/lib/osler/notes-merge.ts`) replaced every
one, and both merge paths in `storage.ts` then wrote **all** merged notes,
one awaited IndexedDB transaction each. Measured before the fix: 2,000
identical notes in, 2,000 identity changes out, 2,000 sequential
transactions; one edited note among 2,000 still rewrote all 2,001. The same
shape sat in the article-highlights merge (tie replaced identical items,
one transaction per article), the annotations store (one transaction per
record in merge/import/migration, plus an O(n²) `find` scan in `importAll`
— 5,000 records, ~260ms of lookup alone on an unloaded run), the note-folder
import, and folder delete (one transaction and one subscriber notify per
child folder and per member note; deleting before the notes cache warmed
also left members pointing at the deleted folder).

Now: an identical note arriving again keeps the local object (equal
timestamp with any field different still goes to the incoming copy — the
worker's tie-break), merges persist only changed records in one transaction
(`persistMergedNotes`, `idbPutRawBatch` for the raw-record stores,
`idbPutBatch` elsewhere), and folder delete re-homes children and members
in two batched writes with one notify each. Dead-export audit re-run the
same round: 3,035 exports, 0 dead. `scripts/test-notes-conflict.mjs` pins
the identity contract and the no-per-record-transaction shape.

## Reviewer round 9: the tour-Escape flake and the four slowest UI flows

PR #486's UI job went 119/120 on "Escape with a tour mounted closes the
settings panel the tour opened", failing in 4.5s with "the fixture pack
quiz-ui-fixture was not the pack served" and hub text - while its own failure
screenshot ~2s later showed the fixture session, stem and tour already up.
`startSession` (`scripts/e2e/specs/quiz.spec.mjs`) waited for the first
`[role="radiogroup"]`, but the hub carries one too (its mode/source pickers),
so the wait resolved on the hub and the single text sample that followed
raced the session mount. It now polls for the fixture stem itself (30s); a
fallback pack never shows it, so the assertion keeps its teeth.

The same CI logs named the suite's four slowest flows (dev run at
`8d357a51`, 120/120, 907 flow-seconds): floating toast/hint 29.7s, videos
27.3s, every settings section 19.7s, Cloudflare panel 19.5s. Each was paying
for repeated app boots its assertions never asked about, and each now boots
once: floating seeds one session and resizes between widths (re-submitting
the report dialog if the ~5s toast expired between measurements); videos
deep-links `?video=` first and returns through the player's own back control
(the hub renders under the player, so the check also requires the player
gone); the settings walk clicks the rail in one load instead of 17
`?section=` boots with a fixed 600ms settle each (10.2s of fixed waiting),
waiting on `aria-current` plus text moving on from the previous section,
since shell text alone clears the old length check before any section
renders; the Cloudflare panel resizes to tablet instead of re-booting, and
drops the clipped whole-section screenshot and fixed settles. Locally
(static export, one flow at a time, shared box under parallel-round load, so
absolute seconds are inflated and only the direction is comparable):
floating 79.5s to 30.2s, videos 34.9s to 13.2s, settings 63.5s to 27.1s,
Cloudflare 60.0s to 29.4s, tour-Escape green. CI on the PR is the clean
measurement.

## Reviewer round: notification-meta merge and bundle answer markers

Two merge/import defects proven with failing tests first. (1) The
account-scoped notification meta merge — in the Worker
(`cloudflare/worker/src/sync-docs.ts`) and mirrored on the client
(`src/lib/osler/storage.ts`) — unioned dismissals and announcement ids but
spread the incoming meta wholesale over the rest, so a stale device's next
push regressed `seenExamResults` (documented in `notifications.ts` as
"unioned on merge", but unioned nowhere), flipped `examResultsSeeded` back
to false, and — on the Worker only — rewound the monotonic
`lastEditEventSeq` cursor: released exam results re-alerted and
content-edit events replayed. All three now merge monotonically
(union / OR / max) on both sides. (2) The bundle mapper
(`src/lib/osler/banks/bundle.ts`) resolved `corrAns` as a position
(`corrAns - 1`) and keyed per-choice uptake by `answerId - 1`, which is
only correct while a bundle's answerIds are a gapless 1..N; a deleted
middle option shifted the correct marker onto the next option. `corrAns`
now resolves by answerId lookup, uptake keys by option position, and a
marker naming no answerId row is refused as `answer_out_of_range`. The
real bundles seen so far have gapless ids, so their mapping is unchanged.

## Paid-instance admin auto-load

Deferred admin sections (users, audit, review, tickets, content studio,
stats, analytics, email, notifications, content inventory) used to fetch
nothing on open on every instance: a "Load data" click, the persisted
Admin → Settings → Behavior toggle, or a route already clicked this
browser session. On a paid instance (`worker.paidPlan: true`) they now
fetch on arrival with no manual step; a free instance keeps the
click-to-load bar unchanged, and an explicit persisted "off" restores it
on any plan. The Worker projects the flag as the single staff-only
boolean `instance.paidPlan` on `GET /v1/admin/me` (admin + content_admin;
students never reach the namespace, and `/v1/config` still drops `worker`
whole). The decision is the pure `shouldAutoPrime` in
`src/components/osler/admin/opt-in-policy.ts`, consumed by `useAutoPrime`
and the Settings toggle; `npm run test:admin-autoload` pins the decision
table and the projection, and a Worker test pins the `/me` shape. The
settings provider now exposes `hydrated` so the paid default cannot fire
over a stored explicit "off" before the persisted settings are read.
Canonical detail: [plan-limits.md](./plan-limits.md).

## QBank session flow: 440s of swallowed click timeouts

The UI suite's session flow (`scripts/e2e/specs/qbank.spec.mjs`, "a session
starts, takes answers and reports a score") took 440.6s locally and reported
"answered 15" for a six-question session in which exactly one answer had
registered. The player keeps neighbouring questions mounted beside the
current one, rendered non-interactive, so the first `[role="radio"]` in the
DOM is a disabled choice of a question that is not on screen; each click on
it waited out Playwright's 30s default timeout, a `.catch(() => {})`
swallowed the failure, and the counter incremented anyway. Fourteen
swallowed timeouts were the 440s, and the final score was real, which is
why the flow stayed green. The flow now clicks only a visible, enabled
choice, with a 5s timeout and no catch; an answer counts only when the
checked-choice count rises after the click (earlier answers stay mounted
and checked in the neighbouring panels, so "some choice is checked" would
pass on leftovers); Next must advance the session counter; and the loop is
bounded by that counter instead of a guessed fifteen. Measured on the same
local build: 440.6s → 19.0s, "answered 6 of 6", and a mutated selector
pointed at disabled choices fails explicitly instead of passing slowly.

## CI lint cache: content strategy, and the dead-export ratchet

The frontend job restored `.eslintcache` between runs and linted with
ESLint's default metadata cache strategy, which keys on file mtime. A fresh
checkout stamps every file with the checkout time, so the restored cache
missed on every file and the full lint ran anyway - the cache was carried
between runs for nothing, while the workflow comment claimed it was keyed
on contents. The lint step now passes `--cache-strategy content`.
Measured locally by touching every linted file to simulate a checkout:
metadata strategy re-linted everything (161s wall, 144s user CPU on a
loaded box), content strategy answered from cache (9.3s wall, 3.0s user),
with identical output (0 errors, 5 warnings) in every mode.

`npm run audit:dead-exports` joins prebuild as the ratchet for the manual
dead-code rounds: it scans the 3,034 export declarations under `src/`
(outside `src/app/`, whose exports are Next.js route conventions) and fails
when a name occurs nowhere else in `src/`, `scripts/` or `cloudflare/` and
not even a second time in its own file. Names used only in their own file
(547, mostly `*Props` interfaces) are over-exported rather than dead and
are reported without failing. The count was already clean except three
type exports referenced nowhere (`SupportThreadResponse`,
`ShortcutBinding`, `ImportMode`), deleted in the same change, so the
ratchet starts at zero instead of at a baseline list.

## CI cost: the sweep wait and duplicated gates

The paint wait (`scripts/e2e/lib/paint.mjs`) schedules its reads instead
of only spacing them: the first read lands one interval before the 900ms
settle floor and the second on it, so a fast route proves the same two
agreeing reads a full interval apart and waits the same settle, without
the interval of overshoot (1000ms) and four extra `painted` evaluations
inside the floor. The sweep's post-walk settle is the same 120ms the
walk used to sleep through, now spent proving stability across it
instead of sleeping and then polling another 200ms. Deterministic wait
per shot: 1320ms → 1020ms and 8 → 4 paint evaluations, ×126 shots =
37.8s a sweep when every route is fast; the 1.5% ink floor, the 15s
cap, and the slow-route polling are unchanged, and a route that never
paints still fails unsettled at the cap. Seven gate steps that were
listed in both `prebuild:chain` and `build` (alias in one, the node
command it resolves to in the other) now run once, in prebuild, which
`npm run build` always runs first; `test:run-chain` fails if a step
drifts back into both. `audit:claim-text` stays twice on purpose
(first in prebuild, again after `next build`). Four exports with no
reference anywhere in code, tests, or docs were deleted
(`modelsForProvider`, `resetAiSchemaCache`, `isSupportedVoiceModel`,
`PDF_SAMPLE_MANIFEST_ITEM`), as was the unreferenced one-off
`scripts/test-csv-roundtrip.mjs`.

## QC hardening: corrupt records, search focus, touch target

A browser QC round (Arabic RTL and English at 1280/820/390, plus corrupt
local data) confirmed three defects, all fixed at the boundary they came
from. Note and folder records are coerced by `normalizeNoteRecord` /
`normalizeNoteFolderRecord` (`src/lib/osler/notes-merge.ts`) at every entry
point — IndexedDB reads, the notes merge, and folder backup imports in
`src/lib/osler/storage.ts` — because one stored note with a non-array
`tags` or a folder with a non-string `name` crashed the whole Notes screen
on every visit, retry included. Good text survives verbatim, bad fields
read as empty/unfiled/epoch, id-less records are dropped, and a
non-numeric tombstone never deletes a live note; covered by
`test:notes-conflict`. The mobile search sheet is a controlled Radix
dialog with no trigger, so closing it dropped focus to `<body>`; its
`onCloseAutoFocus` now returns focus to the mobile search button
(`src/components/osler/app-shell.tsx`). The admin shield shortcut is a
link, so the coarse-pointer button halo never covered it; both bars'
links carry `osler-touch-target` (44px minimum on coarse pointers only).

## Next-action strips

Every study hub now opens with one clear next step, computed from data the
client already has — no new backend. The shared shell is
`NextActionStrip` (`src/components/osler/next-action-strip.tsx`), placed
below the hub content:

| Hub | Signal |
| --- | --- |
| Q-Bank | Resume the in-progress session; weakest topic (below 80% over at least 3 attempts) as a direct drill |
| Quiz / Written | Resume a saved draft; weakest-topic drill |
| Flashcards | SRS due counts (overdue / today / new) with a direct due session |
| OSCE | Resume an unfinished station (returns to the pack's first station — pre-existing behaviour) |
| Library | Continue reading at the saved position (books; articles keep no position) |
| Video | Resume at the saved watch position |

Tones: `warning` for work in progress or due, `primary` for a suggestion
with nothing started, `neutral` for the quieter weakest-topic card. All
copy ships in English and Arabic together, with 44px touch targets,
accessible names, and reduced-motion support.

## Cohorts

Cohort (batch) tenancy is implemented and tested locally end to end:
migration `0044_cohort_native_scope.sql` brings existing instances onto
the seam (tables plus membership backfill), the authz matrix passes
99/99, and `/c/<batch>` was verified in a local browser in Arabic and
English. Canonical detail: [`cohort-tenancy.md`](./cohort-tenancy.md).
Operational launch (wildcard DNS/TLS, Google/Turnstile on cohort hosts,
`_redirects` edge behaviour, email delivery) still needs a real deploy
and is documented there as deferred, not done.

## Sync: delta push

Push responses no longer echo merged records back (the response is
`{updatedAt}` per kind), and heavy kinds delta-push against a persisted
hash baseline (`src/lib/osler/sync-baseline.ts`): only changed records
upload, dirty tracking survives reload, and the 409 optimistic-concurrency
check is unchanged. No stored-data format changed, delta never deletes,
and old instances keep working with either client. Covered by
`test:sync-delta` and `test:sync-protocol` in `prebuild`.

## Feature flags, config, themes

Every flag and config switch is catalogued in
[`feature-flags.md`](./feature-flags.md). Themes were isolated out of
config into `src/lib/osler/themes.ts`; `public/osler.config.json` shrank
from 518 to 101 lines with full backward compatibility (`themes.custom`
replaces the set, absence means built-ins). The nbme/UrWorld skin is a
theme and is untouched by the split.

## Agent operations CLI

One entry point, `scripts/osler.mjs`, covers setup, local deploy,
migrations, content publishing, backup/restore, and health checks, with
`--help`, examples, dry-run by default, `--confirm` for remote actions,
`--json` output, and unified exit codes. Index:
[`agent-operations.md`](./agent-operations.md).

## Native app and guided wizard

The native Instance Manager gained readiness checks (health, secrets,
redeploy) and a four-step guided setup wizard in plain language, Arabic
and English, with immediate validation and a real device check. The
wizard is honest that the publishing step is not wired yet; the upgrade
run is wired but unproven against a live bucket until a trial deploy.
See [`desktop-app.md`](./desktop-app.md) and
`native-instance-manager/STATE.md`.

## Admin assistant

The in-panel assistant runs the same MCP tools as external clients, with
reads immediate and every write a signed proposal the admin confirms with
exact arguments. On top of that: per-page contextual quick actions, a
before/after diff preview before confirmation (secrets redacted),
proactive alerts on first open (stale tickets, error spikes; counts and
ages only, no polling), conversation search and Markdown/text export
(pending proposals are never exported, protecting the confirmation
token), readable thinking/tool status in Arabic and English, and undo for
the five reversible actions — itself a new signed proposal through the
normal confirmation path, never a direct execution.

## Accessibility

Measured, then fixed, then locked in with prebuild audits: every form
control has an accessible name (413/413; `audit:form-labels`), touch
targets reach 44px on coarse pointers without changing the visual size
(`audit:touch-focus`), a 2px `:focus-visible` outline covers elements
without their own ring, and one roving-focus helper drives all tab and
radio groups (arrows, Home/End, RTL-aware, automatic activation;
`audit:tab-semantics`, `test:roving-focus`). RTL disclosure chevrons
mirror correctly, guarded by `audit:rtl-icons`.

## Documentation discipline

`audit:claim-text` runs first in `prebuild`: every check script must
carry a CLAIM line stating what it proves, so a missing claim fails in
seconds before merge instead of reddening CI after it. Pull requests
carry proper descriptions — what changed, why, and how it was verified.
