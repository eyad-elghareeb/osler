# Storage and sync

Commits: `c84498a2` and the `refactor(storage)` series, `b90087c7`,
`bcbb2f57`, `7e7d250b`, `044f06fc`, `84aa7e33`, `6b5c14a9`, `1712bc7c`,
`44907c14`, `f3c59ff6`, `b51e320e`, `9670720b`, `a2f1261b`

## One guarded door

The app had 178 files reading `localStorage` directly. Every one of them was a place
where a refused write (a private window, a full quota, a partitioned embed) either
threw during render or silently diverged from the UI.

`@/lib/osler/local` is now the only door: `readLocal`, `writeLocal`, `removeLocal`
and the session variants. It keeps the last value in memory for the page, reports
whether the write persisted, and drops the in-memory value when another tab changes
it. `audit:local-storage` is wired into the build and fails on a direct access
outside that module and the three inline pre-paint scripts. The series walked the
baseline down module by module (178 to 166 to 119 to 83 to 65 to 45 to the pre-paint
scripts), and the rule about which writes may lead the cache and which may not is written
down where the store is (`src/lib/osler/storage.ts`).

The rule that came out of it, repeated in a dozen commits: the write may stay
best-effort, the claim may not.

## What a device-move backup carries

`bcbb2f57`, `7e7d250b`, `044f06fc`, `84aa7e33`

The transfer payload (`storage.exportData` / `storage.importData`) skipped two kinds
the cloud syncs: library bookmarks and ink annotations. A student who moved phones
with a backup file got their progress back and silently lost every bookmark and every
page of handwriting, and the panel reported "Backup downloaded successfully" over it.

- The payload now carries `osler_bookmarks` (grow-only union, the same rule the
  cloud merge uses) and `osler_annotations` (newest `updatedAt` wins per record,
  tombstones included).
- Ink over the 1 MB payload cap is left out with an `osler_annotations_omitted`
  marker instead of a payload the sealed P2P envelope would refuse. The export
  screen and the restore card both say how many annotations the file leaves behind.
- Settings were skipped as "device preferences", which was wrong for a subset:
  reading positions, epub highlights and quiz settings are work. `exportSyncedSettings()`
  is now the one reader for that set, the payload carries it as `osler_settings`, and
  the import fills only keys this device has no value for, so a restore never
  overwrites a value chosen on the device it lands on.
- The P2P accept dialog names everything that will merge: notes, ink, bookmarks,
  settings, and a warning when the sender left ink behind for size.
- The account-switch prompt counts ink, bookmarks, the tracker and the
  work-bearing settings, because "keep the cloud copy" wipes the device, and a
  student was choosing it without being told their handwriting was in the other
  column.

`scripts/audit-backup-coverage.mjs` makes the class structural: every kind in
`SYNC_KINDS` must be carried by the transfer payload or named in `EXEMPT` with a
reason. Settings is no longer exempt; the missing-only rule is asserted, so a later
"just merge everything" rewrite fails the build.

## Merge rules

`e47fb6d3` records why the settings merge rules differ by path: newest-wins is wrong
for text and right for a schedule.

- **Notes** (`f3c59ff6`, `b51e320e`): before an incoming note replaces a local one
  with different text, the local body is kept as its own note marked `conflictOf`.
  The copy's id is derived from the note it preserves
  (`<id>::conflict::<updatedAt>`), so two devices running the same merge produce the
  same copy instead of two, and a repeat merge never multiplies it. No copy is made
  when the bodies match, when the incoming body is older, when the local body is
  empty, or when either side is a tombstone. An open editor watches the stored note
  and stops autosaving when it changed underneath, offering "load the newer version"
  or "keep what I wrote as its own note".
- **Flashcards** (`44907c14`): the schedule still follows the newest review, but the
  counters merge as max. A card reviewed 5 times on the phone and once more on a
  laptop that had pulled late used to come out as 3 reviews.
- **Tracker** (`9670720b`): orphaned cards (live card, board not live) are moved into
  the first live board with a fresh `updatedAt`, and the move is reported.

## Sync status

`a2f1261b`: a cycle that quarantined a kind reported "Synced" regardless, so the
lasting signal a student saw was the false one, while that kind's edits existed only
on the device. `CloudSyncStatus` gains an `error` state that keeps the previous
last-synced time instead of stamping a new one, and every consumer branches on it
(the card, both shell dots, the mobile scroll-away bar's prop type).

`37c0191f` guards the client/worker sync-kind mirror, so a kind added on one side
fails the build on the other.

## What is not proven

The backup and merge paths are asserted by reading and by Node harnesses, not by two
real devices. Several commits say so explicitly: producing a per-kind sync refusal
needs a Worker that rejects one document, and that could not be staged here.
