# Study Tracker V2 Patch — UI polish, scheduling, advanced to-dos, curriculum

> **Historical.** The paths this note names under `tauri-admin/` belong to the Tauri app that 0.6.0 removed; the note is kept as the record of that change, not as a description of the tree now.


Drop-in patch for the **osler-study-tracker** project. No new dependencies, no
database migrations, **no Cloudflare Worker changes** — the worker keeps running
exactly as deployed; only the Next.js app (and the optional Tauri admin panel)
are touched.

---

## 1. How to apply

```bash
# from your project root (the folder containing package.json / src / cloudflare)
unzip -o osler-study-tracker-v2-patch.zip -d .
npm run build        # or your usual build/deploy (Cloudflare Pages, serve, Caddy…)
```

- Every file in the zip lands at its real project path — overwriting is safe
  for all 17 modified files; `curriculum-picker.tsx` is the single NEW file.
- `curriculum.example.json` and this `PATCH-README.md` are reference files —
  keep or delete them, the app ignores them.
- Back up first if you like (`git status` will show the 17 modified files).
- The Tauri admin panel picks up its new Curriculum tab the next time it loads
  `tauri-admin/frontend/` (restart the panel or rebuild the binary).
- Verified before packaging: `tsc --noEmit`, `eslint`, the full prebuild audit
  suite (i18n parity, prefix parity, bundle roundtrip, admin jargon/errors,
  route-ready) and `next build` all pass; the tracker + curriculum flow was
  additionally exercised end-to-end in a real browser.

## 2. What changed

### Instance-specific lectures that link everything together (the big one)

Admins define their instance's course plan — **courses → lectures → links** —
in `osler.config.json` under a new `curriculum` section. Students open the
**Curriculum** button on the study tracker and import any lecture as a fully
wired card: the lecture's name becomes the title, its subject/date carry over,
its Osler content links (QBank packs, videos, decks, OSCE stations, articles,
external URLs) attach as quick links, and its to-do checklist is pre-seeded —
each row may even carry its own deep link ("Solve the MCQs" jumps straight
into the pack). Import a whole course in one tap; every board stays fully
editable afterwards and students can add their own tasks beside imported ones.

- `sourceLectureId`/`sourceLectureLabel` on each imported card drive a
  **"From curriculum" badge** and honest re-import detection (imported lectures
  show an "Imported" state instead of silently duplicating).
- The card editor's link picker gains a **Lectures (curriculum)** group that
  attaches a lecture's whole link bundle to any existing card.
- Two ways for admins to author it:
  1. **Tauri admin panel → Config Editor → new Curriculum tab** — a structured
     course/lecture/link/to-do editor saved through the existing
     `write_config` command.
  2. **By hand** — copy `curriculum.example.json`'s `curriculum` object into
     `public/osler.config.json` (schema documented in `src/lib/osler/config.ts`).
- Malformed entries never crash anything: `normalizeCurriculum` bounds arrays
  and validates kinds/uids/dates, dropping bad rows quietly.

### Advanced to-dos (Notion-style)

- **Subtasks**: every row can carry nested subtasks (one level). Parents move
  with their children; subtasks stay indented in the card preview and editor.
- Row actions on hover: **move up/down** (blocks travel with subtasks),
  **indent / outdent**, **add subtask** (inline composer under the parent),
  **attach link** (per row, unchanged), **turn into card** — a row becomes
  its own card taking its link and subtasks with it.
- Sync-safe: `normalizeRecord` folds subtask-of-subtask chains to the outer
  parent, drops dangling references, cuts cycles, and clamps every bound —
  verified by unit smoke tests. Old records (and old clients) pass through
  untouched; new optional fields degrade gracefully on older replicas.

### Proper scheduling with accurate dates

- **Locale-aware week start** in the calendar (Monday-first in Europe/ar,
  Sunday-first in the US — probed via `Intl.Locale.weekInfo`, safe fallback),
  instead of the previous hard-coded Sunday grid.
- **"Today" jump button** appears whenever you scroll away from the current
  month; done cards render struck-through; the unscheduled rail shows a count.
- **Board preferences persist**: view (kanban/calendar/table) and group-by now
  write through to `board.prefs` per board, so every board remembers how you
  left it — and the shareable `?board=&view=` URL stays current via
  `replaceState` without polluting history. A `?view=` deep link still wins
  for the board it lands on.

### Notion-like polish & fluidity

- Kanban cards **glide** on add, remove and lane moves (framer-motion `layout`
  springs, ≤0.3 s, fully disabled under `prefers-reduced-motion`).
- Quieter lanes (borderless "ghost" add-row, softer fills), drag-over lane
  ring, curriculum badge + indented subtasks on card previews, toast feedback
  for imports and convert-to-card.

## 3. Modified files (17 + 1 new)

| Area | Files |
|---|---|
| Curriculum schema + normalization | `src/lib/osler/config.ts`, `public/osler.config.json` |
| Tracker domain (subtasks, provenance, import) | `src/lib/osler/tracker/{types,logic,store,index}.ts` |
| Views | `src/components/osler/study-tracker/{study-tracker-page,kanban-view,kanban-card,card-editor,calendar-view,link-picker}.tsx` |
| NEW — curriculum import dialog | `src/components/osler/study-tracker/curriculum-picker.tsx` |
| i18n (en + ar shipped together) | `src/lib/osler/i18n/{en,ar}.ts` |
| Tauri admin panel | `tauri-admin/frontend/views/config.js`, `tauri-admin/frontend/i18n.js` |
| Docs | `docs/study-tracker-plan.md` |

## 4. Compatibility notes

- **Worker/sync**: zero changes. The `tracker` sync kind carries the new
  optional fields (`parentId`, `sourceLectureId`, `sourceLectureLabel`)
  transparently — per-record last-writer-wins merge is schema-agnostic.
  Older clients strip the new fields on write (graceful, no errors).
- **Storage**: no IndexedDB schema bump — tracker records keep the same
  `{ key, value }` store; normalization hardens every incoming shape.
- **Dependencies**: none added; everything reuses framer-motion, lucide,
  shadcn primitives and the existing config/search infrastructure.

## 5. Curriculum schema quick reference

```jsonc
"curriculum": {
  "courses": [{
    "id": "cardio-2026",          // any stable string
    "name": "Cardiology Block 2026",
    "lectures": [{
      "id": "lec-1",               // stable within the course
      "name": "Lecture 1: Heart failure",
      "subject": "Medicine",      // optional — matched to board subjects by name
      "date": "2026-11-10",       // optional — local YYYY-MM-DD
      "todos": [{ "text": "Solve the MCQs",
                   "link": { "kind": "qbank", "uid": "…", "title": "…" } }],
      "links": [{ "kind": "qbank|flashcard|osce|video|library|external", … }]
    }]
  }]
}
```

The **Curriculum button only appears on students' trackers when the instance
ships at least one course** — an empty `curriculum` section keeps the UI
exactly as before.
