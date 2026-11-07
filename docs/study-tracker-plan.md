# Study Tracker — Build Plan

> Notion-database-style study tracker for Osler. Lives under the **Learn** hub as its own sub-view/route (`/study-tracker/`), inspired by the user's `Medical Topics To-do.html` mockup (kanban lanes, subject chips, per-card checklists with MCQ/video deep links, drag-to-status semantics, overall progress bar).
>
> Branch: `study-tracker` (cut from `main` @ babfda2). Nothing deploys without the user's explicit per-instance approval (house rule #307).

## Product decisions (agreed with the user)

| Decision | Choice |
|---|---|
| Route & nav | `study-tracker` OslerView, `/study-tracker/` route page, card in the Learn hub, `LEARN_SUBVIEWS` + `VIEW_ORDER`, haptics + view transitions, shortcuts, full `en`+`ar` i18n |
| Boards | Multiple boards (e.g. "Family medicine midterm"); board switcher present, deleting a board deletes/cascades its items |
| Subjects | Preset color-coded medical subjects (Medicine, Surgery, Pediatrics, OB/GYN, Psychiatry, Community, Geriatrics, Others), fully editable (rename / recolor / add / delete) |
| Custom fields | User-defined color-coded select fields (Notion-style) beyond subject; kanban lanes can group by any of them |
| Item fields | title · status (Not started / In progress / Done) · subject · due date · custom-field values · to-do checklist (each row may carry a link) · card-level quick links · notes |
| Grouping | Group by status / subject / due-date buckets / any custom field — segmented control like the mockup's; filter chips (subject) across all views |
| Views | **Kanban** — drag cards between lanes; **Calendar** — month grid, drag a card onto a day to reschedule, click opens the card; **Table** — dense inline-editable rows. Board view choice persists in board prefs |
| Status drag semantics (mockup) | → Done ticks every to-do; → Not started unticks them; → In progress ticks the first to-do when nothing is ticked |
| Progress | Auto-computed from the checklist (ticked/total); cards without any to-dos show no bar (no manual slider) |
| Today strip | Overdue / due-today counts + overall progress bar above every view |
| Add from Osler | Picker over the global search index seeds cards with pre-attached links: QBank packs (`/qbank/?uid=`), videos (`/videos/?video=`), flashcards (`/flashcards/?uid=`), OSCE (`/osce/?uid=`), library (`/library/?article=`) + external links |
| Calendar tooling | Board month grid hand-rolled (42 cells); date picking in the editor uses the vendored shadcn `calendar.tsx` (react-day-picker already in deps) |
| Libraries | **No new dependencies.** Kanban drag = framer-motion (already house-standard); table = hand-rolled; calendar grid = hand-rolled; day-picker = existing dep |

## Sync design (the differentiator)

- New dedicated sync kind **`tracker`** (NOT riding `settings`) — number 11 in `SYNC_KINDS` on both sides:
  - Worker: `cloudflare/worker/src/sync-docs.ts` → `SYNC_KINDS` + `TIMESTAMP_KIND.tracker = { field: "updatedAt" }` (per-record last-writer-wins merge — ✅ done).
  - Client: `src/lib/osler/storage.ts` `SYNC_KINDS` mirror (✅ done).
- **Per-record granularity with diff-style pushes**: each record (board or item) is an individual IndexedDB entry in the new `trackerRecords` store (DB v10, generic `{ key, value }` shape → auto-hydration covers it).
- A module-level dirty map (`trackerDirty: Map<id, takenUpdatedAt>`) tracks records changed locally since the last push. The background sync loop, when pushing `tracker`, exports only dirty records (`exportSyncSnapshot(kinds, { trackerIds })` full — first push after a fresh baseline — or dirty-only afterwards) and clears only the entries whose `updatedAt` still matches what was sent (a re-dirtied record stays queued).
- Full pushes happen on fresh baselines (server timestamp 0 / initial reconcile) so nothing is ever missing; server-side merge is no-op-priced on unchanged content.
- Deletes propagate as **tombstones** (`deletedAt`), like `videoProgress` — clears win on every replica; server keeps them in the kind doc (bounded size).
- Every merge/import path runs incoming records through `normalizeRecord()` (id-prefix discipline `bd-`/`it-`, bounded strings, validated colors/status/links) so P2P/cloud payloads can never internalize malformed shapes.
- Realtime pokes + full reconcile work unchanged (all generic over `SYNC_KINDS`); cloud event map gains `"osler-tracker-changed": "tracker"`.
- File/QR backup: tracker records carried under `osler_tracker_records` in `importData`/build export (same caps path).

## Architecture

```
src/lib/osler/tracker/            # folder module, public barrel index.ts
  types.ts        # TrackerBoard/TrackerItem/Todo/Link/FieldDef, colors, key helpers   ✅
  defaults.ts     # preset subjects, titled factories (newBoard/newItem), id helper   ✅
  logic.ts        # local dates, due buckets, applyStatusDrop, groupLanes/laneOf,     ✅
                  # sortLaneItems, normalizeRecord — pure, no I/O
  store.ts        # mutators on top of storage.tracker (board/item CRUD, subject/field
                  # editing, todo/links, applyStatusDrop integration)   ← pending
  index.ts        # barrel
cloudflare/worker/src/sync-docs.ts                                                # kind  ✅
src/lib/osler/storage.ts    # DB v10 store, SYNC_KINDS mirror, tracker singleton,  ← in progress
                            # exportSyncSnapshot tracker branch, mergeCloudSnapshot branch,
                            # importData branch, dirty-map mechanics
src/lib/osler/cloud.ts      # "osler-tracker-changed": "tracker" event map; background push        ← pending
                            # exports dirty-only incl. the taken-dirty contract
src/components/osler/study-tracker/   # view shell (boards, today strip, grouping segmented
                                      # control), kanban board, month calendar, table,
                                      # card editor sheet, Osler link picker   ← pending
src/app/(app)/study-tracker/page.tsx  # route  ← pending
i18n keys: `studyTracker.*` in BOTH en+ar tables   ← pending
```

- House style: storage.ts owns persistence/sync internals (like notes/achievements/videoProgress); the tracker folder module owns domain logic; components never touch IDB.
- Kanban lanes resolve labels at the UI layer; `logic.ts` returns bucket keys only (i18n stays out of lib).
- Peer dependencies to reuse: `framer-motion` (drag, springs, `MOTION_*` tokens), shadcn `<Calendar>`, lucide icons, `cn()`, `<InteractiveCard>`/`Pressable` primitives, `withViewTransition()` + `haptic()` wiring, `useSwipeBackDismiss` (disabled while dragging/editing).

## Build sequence (tick as done)

1. ✅ Branch `study-tracker`; clean stale branches (none existed — only `main`).
2. ✅ Worker `sync-docs.ts`: kind + timestamp merge field.
3. ✅ `tracker/types.ts`, `defaults.ts`, `logic.ts`.
4. In progress → `storage.ts`: DB v10 store ✅, SYNC_KINDS ✅, then tracker singleton (get/all/put/subscribe/merge/takeDirty/clearDirty/markAllDirty), `exportSyncSnapshot` tracker branch + ids filter, `mergeCloudSnapshot` branch, `importData` branch.
5. `cloud.ts`: event map + background push dirty-only + full-push-on-fresh-baseline + clear-dirty on 2xx.
6. `tracker/store.ts` + barrel: board/item CRUD etc.
7. Nav wiring: `OslerView`, `LEARN_SUBVIEWS`, `VIEW_ORDER`, `routeFor`, `useCurrentView`, Learn hub card, shortcut.
8. Components: view shell + kanban + calendar + table + editor + Osler picker (+ status-drop semantics, drag disable during edits, safe-area overlays).
9. i18n `studyTracker.*` (en+ar same commit), then `npx tsc --noEmit`, `npm run lint`, `npm run build` (audit:bundle note), per-logical-change commits.
10. Worker unit tests for the new kind if the worker package has a test script.
11. Commit ends; deploy ask happens only if the user says so.

## Open pointers

- `/v1/sync` routes are generic over `SYNC_KINDS` — no route edits needed (verified).
- Engine/plugin model: the tracker is a user feature, not an engine plugin — no `osler.config.json` change; but Respect `engines.*` only for the Osler-link picker (search index already covers only enabled engines).
- Exam-safety: never attach exam packs as links (they are not public content routes).

## V2 — polish, scheduling accuracy, advanced to-dos, curriculum (2026-11)

### Curriculum (admin-defined lectures, students import)

Instance admins own a course plan in `osler.config.json` → `curriculum.courses[]`
(course id + name → lectures: id, name, optional subject/date, pre-seeded
to-dos, pre-attached links). Normalized on load (`normalizeCurriculum` in
`config.ts`); editable two ways:

- Tauri admin panel → Config Editor → **Curriculum tab** (structured course →
  lecture → link/to-do editor, saved through `write_config`).
- Raw JSON / any text editor (schema documented in `config.ts`).

Students import lectures as cards via the **Curriculum picker** (GraduationCap
button on the tracker header, only mounted when the instance ships courses):
one lecture → one card (title, subject matched by label, date, links, to-dos),
or a whole course in one batch. Imports are deduped through
`TrackerItem.sourceLectureId` (`<courseId>::<lectureId>`), badges keep the
course name via `sourceLectureLabel`, and the card editor's link picker can
attach a lecture's whole link bundle (`onAttachMany`). Students keep full
freedom to add their own tasks alongside imported ones. No worker change —
curriculum rides the static config every client already loads.

### Advanced to-dos

- `TrackerTodo.parentId` — one nesting level, Notion-style. `normalizeRecord`
  clamps subtasks-of-subtasks and orphans; editors keep children contiguous
  after their parent so rows move as blocks (`todoBlocks` in `logic.ts`).
- Editor rows gained hover actions: move up/down (blocks carry their
  subtasks), indent / outdent, add subtask (inline composer under the parent),
  and "turn into card" (`convertTodoToItem` — the row's text becomes a card
  title, its link and subtasks follow, the source row is removed).

### Scheduling accuracy

- `monthGrid` now starts weeks on the user's locale (`localeWeekStart()` via
  `Intl.Locale.weekInfo`, Sunday fallback) instead of hard-coded Sunday.
- Calendar: "Today" jump button, done cards render struck-through, unscheduled
  rail shows its count.
- Board view + group-by choices persist to `board.prefs` (write-through) and
  the `?board=&view=` URL stays current via `replaceState` for sharing; a
  `?view=` deep link still wins over prefs for the landing board.

### Fluidity

Kanban cards animate add/remove/lane-move with framer-motion `layout` +
`AnimatePresence` (springs ≤0.3s, `prefers-reduced-motion` honored via
`useReducedMotion`). No new dependencies anywhere.

## V3 — nested curriculum tree, board/table/calendar upgrades, tiles strip (2026-11-07)

### Shipped after the plan above

- **Nested curriculum folders** (`tree` in `config.ts` → recursive admin tree
  editor with folder create/rename/delete/move; students browse root folders →
  subtrees; derive-on-save keeps legacy `courses[]` dual-write).
- **Inside-lane card ordering** via fractional `order` (survives sync), slot
  insertion during drag, same-lane reorder, edge auto-scroll, touch-safe drag.
- **Resizable table columns** (persisted `colWidths`, `tableLayout: fixed`,
  auto last column; floating dropdown menus for status/subject/field cells).
- **Scroll shell**: page rides `.osler-page`; calendar rows auto-size
  (`minmax(88px,1fr)`); table rows gain touch height.
- **Today strip** rebuilt as QBank-style StatTiles + a daily-goal ring card
  (`ActivityRings`: tasks / to-dos / due-today catch-up).
- **Curriculum cloud overlay** awaited before `loadConfig` resolves (route
  buttons race fixed); admin Curriculum console at `/admin/curriculum`
  (worker `/v1/admin/config` + public `/v1/config` serving).
- **Osler picker**: "Browse" mode with per-type folder stacks.

### Final polish status

- Board lanes centered on wide screens (`justify-content: safe center` w/
  inline fallback after two Tailwind v4 utility dropouts — see
  ARCHITECTURE memory on the extractor).
- Editor field rhythm, picker visual pass, curriculum button hardening done.
- Everything behind tsc + eslint + i18n parity + build.

*Last updated: 2026-11-07, V3 shipped — pre-review for PR. Branch: `study-tracker`, 17 commits ahead of `main`.*
