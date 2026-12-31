# Player & tracker plugins — plan and contract

Settled with Eyad (2026-12-31):

- The **Osler player stays in core**, merged into the code.
- A **shared quiz core** (session state, answer recording, scoring,
  tutor/exam answer isolation, curriculum links) is the platform every
  player builds on. The core records; a player only renders.
- **UrWorld is the first first-party player plugin** (`plugins/urworld/`),
  **NBME is a theme inside that same plugin** (one plugin, not two), and
  **Study tracker is a plugin** (`plugins/study-tracker/`) whose data
  lives in the plugin and which reads student progress (`progress.read`).
- **Curriculum + QBank stay core**, linking questions, videos, library
  and PDFs.
- All three are **installed by default and disableable**
  (`defaultInstalled`, official `osler.*` only). Disabling the chosen
  player falls back to the Osler player.
- The student **chooses the player in settings** (quiz settings panel).
- **Official exams use the official player only** — interface mode is
  locked during a timed attempt (`EXAM_LOCKED_SETTINGS`).
- **Anyone can build an alternative player or tracker**: a declarative
  player is a `contributes.quizThemes` entry (`ui.quizTheme`, base
  `osler` or `urworld`, numeric tokens + layout enums, no code, no CSS)
  rendered by the host over the same core session; an alternative
  tracker uses the same page/navigation/search/dashboard/progress
  surfaces as the official one. The student can later shape any look
  or experience that suits them, without touching scoring.

## What moved

- `src/components/osler/qbank/urworld/*` → `plugins/urworld/src/`
- `src/components/osler/study-tracker/*` + `src/lib/osler/tracker/*`
  → `plugins/study-tracker/src/` (+ `src/lib/`)
- NBME rendering stays a theme of the UrWorld runner
  (`interfaceMode: "nbme"`, same `osler.urworld` plugin; the legacy
  `osler.nbme` install row is deleted on read)

Host mount points import from `@plugins/<name>/src/...` only. The sync
transport that carries tracker records stays core infrastructure (the
same role `plugin.data` storage plays for other plugins); the records
themselves are the tracker's plugin data.
