<p align="center">
  <img alt="Osler Logo" src="public/assets/icon.svg" width="112" height="112">
</p>

<h1 align="center">Osler</h1>

<p align="center"><strong>Medical Study Platform</strong></p>

<p align="center">
  English · <a href="docs/README-ar.md">العربية</a>
</p>

<p align="center">
  <img alt="License" src="https://img.shields.io/badge/License-AGPL--3.0--only-0ea5e9?style=flat-square">
  <img alt="PWA" src="https://img.shields.io/badge/PWA-Ready-5A0FC8?style=flat-square">
  <img alt="i18n" src="https://img.shields.io/badge/i18n-EN%20%7C%20AR-10b981?style=flat-square">
</p>

Osler is an open-source medical study platform: question banks, flashcards, OSCE stations, articles and video lessons in one installable PWA, with full Arabic RTL support, optional cloud accounts and cross-device sync. It is local-first by default and can be self-hosted on the Cloudflare free tier.

## Showcase

> **Demo content warning:** every screenshot and animation below shows
> Osler itself running its own bundled demo content with a demo student
> account. Nothing here is taken from another platform, and the demo
> questions, articles, flashcards and patients are fictional sample data —
> not clinical reference material and not medically reviewed. No real
> student data appears anywhere in the showcase.
>
> Arabic screenshots live in the [Arabic README](docs/README-ar.md#معرض-الصور).

<img alt="Osler dashboard with continue-learning card, attempt stats, accuracy, day streak and daily goal" src="docs/assets/screenshots/desktop/dashboard-en-1280.webp" width="1024">

### Question bank

| Custom test builder | Tracker & analytics |
|---|---|
| <img alt="Custom Q-Bank builder: pick source packs, test mode and question count" src="docs/assets/screenshots/desktop/qbank-custom-en-1280.webp" width="500"> | <img alt="Q-Bank tracker with accuracy, recent sessions and per-pack progress" src="docs/assets/screenshots/desktop/qbank-tracker-en-1280.webp" width="500"> |

**Tutor mode with instant explanations** — answer, submit, read why.

<img alt="Animated: answering a clinical vignette in tutor mode and getting the explanation immediately" src="docs/assets/screenshots/desktop/qbank-session-en-1280.gif" width="880">

| UrWorld exam-style runner | Written answers, graded with AI |
|---|---|
| <img alt="UrWorld runner: classic exam-style interface with question list, mark flag, lab values, calculator and elapsed timer" src="docs/assets/screenshots/desktop/qbank-urworld-en-1280.webp" width="500"> | <img alt="Written question with a response editor and Grade with AI, manual grade and photo options" src="docs/assets/screenshots/desktop/written-en-1280.webp" width="500"> |

### Flashcards and library

| Flashcards hub | Reveal and rate on mobile |
|---|---|
| <img alt="Flashcards hub with due counts, new/learning/mature breakdown and decks" src="docs/assets/screenshots/desktop/flashcards-en-1280.webp" width="500"> | <img alt="Animated: revealing a flashcard answer on mobile, rating it Good and moving to the next card" src="docs/assets/screenshots/mobile/flashcards-en-390.gif" width="300"> |

**Article library** — browse by specialty, read with a table of contents.

<img alt="Animated: browsing the article library by specialty and opening a heart-failure article" src="docs/assets/screenshots/desktop/library-en-1280.gif" width="880">

### Notes, study tracker and plan

| Notes studio | Study tracker board |
|---|---|
| <img alt="Notes studio editing a cardiology summary note in a folder" src="docs/assets/screenshots/desktop/notes-en-1280.webp" width="500"> | <img alt="Study tracker kanban board with subjects, due dates, to-dos and progress" src="docs/assets/screenshots/desktop/study-tracker-en-1280.webp" width="500"> |

**Ticking off a task** — open a card, check a to-do, progress moves.

<img alt="Animated: opening a study tracker card and ticking a to-do from two of four to three of four" src="docs/assets/screenshots/desktop/study-tracker-en-1280.gif" width="880">

| Today's study plan | Profile & activity |
|---|---|
| <img alt="Today's plan mixing due reviews, weak-topic practice and new questions" src="docs/assets/screenshots/desktop/study-plan-en-1280.webp" width="500"> | <img alt="Profile with accuracy, study streak, activity chart and achievements" src="docs/assets/screenshots/desktop/profile-en-1280.webp" width="500"> |

### PDF reader with smart inking

Draw-and-hold snaps a freehand loop to a clean shape.

<img alt="Animated: circling a heading in a lecture PDF, the stroke snapping to a clean ellipse, then underlining a line" src="docs/assets/screenshots/pdf/pdf-ink-en-1280.gif" width="880">

<img alt="PDF reader with pen toolbar, ink colours and a demo lecture page" src="docs/assets/screenshots/pdf/pdf-reader-en-1280.webp" width="640">

### OSCE, videos and settings

| OSCE stations | Video lessons |
|---|---|
| <img alt="OSCE hub with clinical-skills stations by specialty" src="docs/assets/screenshots/desktop/osce-en-1280.webp" width="500"> | <img alt="Video lessons hub grouped by specialty" src="docs/assets/screenshots/desktop/videos-en-1280.webp" width="500"> |

| Plugins & Anki export | AI settings |
|---|---|
| <img alt="Settings: plugins marketplace with official plugin cards, sources and Anki export" src="docs/assets/screenshots/desktop/settings-plugins-en-1280.webp" width="500"> | <img alt="Settings: AI assistant provider, model and grading options" src="docs/assets/screenshots/desktop/settings-ai-en-1280.webp" width="500"> |

### Plugins

Plugins are per student: the super admin decides whether they are allowed
at all, then each student installs only what they want from
**Settings → Plugins**. The marketplace shows compact cards; tapping one
opens its full details — description, every permission, declared network
domains, trust, version and settings — before anything is installed.
Off-by-default plugins load nothing until installed, updates that grow
permissions ask again, and uninstalling deletes the plugin's data after a
warning. Community plugins are declarative `manifest.json` packages (no
plugin code runs in Osler or on the server), installed from a local ZIP by
drag-and-drop or from a GitHub source; official plugins live in the same
one-folder-per-plugin structure under [`plugins/`](plugins/README.md) and
go through the same validator, consent and settings system.

<img alt="Plugins marketplace in Settings: compact cards for the official plugins with installed state, off-by-default badges and permission counts" src="docs/assets/screenshots/desktop/plugins-marketplace-en-1280.webp" width="1024">

| Plugin details & permissions | Scientific calculator |
|---|---|
| <img alt="Scientific calculator plugin detail modal listing its permissions, surfaces and settings" src="docs/assets/screenshots/desktop/plugin-detail-en-1280.webp" width="500"> | <img alt="Scientific calculator plugin page showing the clean-room fx-991ES PLUS body, ready to use with no firmware file" src="docs/assets/screenshots/desktop/plugin-calculator-en-1280.webp" width="500"> |

| Pomodoro timer | Spotlight search |
|---|---|
| <img alt="Pomodoro focus timer floating over the dashboard at 25:00" src="docs/assets/screenshots/desktop/plugin-pomodoro-en-1280.webp" width="500"> | <img alt="Spotlight floating search bar with heart failure results from the Osler index" src="docs/assets/screenshots/desktop/plugin-spotlight-en-1280.webp" width="500"> |

| Notion library | Drawing pages (Excalidraw) |
|---|---|
| <img alt="Notion articles listed in the library sidebar beside the bookmarks, with the article library alongside" src="docs/assets/screenshots/desktop/plugin-notion-library-en-1280.webp" width="500"> | <img alt="Excalidraw drawing page inside Notes with its toolbar and a drawn ellipse on the canvas" src="docs/assets/screenshots/desktop/plugin-excalidraw-en-1280.webp" width="500"> |

| Google Translate | Voice dictation (tinyASR) |
|---|---|
| <img alt="Context menu over selected text offering Translate with Google beside Copy and the calculator" src="docs/assets/screenshots/desktop/plugin-google-translate-en-1280.webp" width="500"> | <img alt="Written-answer field with a Dictate by voice (on-device) button under the response box" src="docs/assets/screenshots/desktop/plugin-voice-dictation-en-1280.webp" width="500"> |

| Anki export | Webhooks |
|---|---|
| <img alt="Anki setup plugin page explaining AnkiConnect on desktop and .apkg downloads on mobile" src="docs/assets/screenshots/desktop/plugin-anki-en-1280.webp" width="500"> | <img alt="Webhooks plugin page explaining HMAC-signed deliveries and replay from Settings" src="docs/assets/screenshots/desktop/plugin-webhooks-en-1280.webp" width="500"> |

| Graphing calculator (Upsilon) | |
|---|---|
| <img alt="Graphing calculator plugin page in the Osler shell asking for your own Upsilon epsilon.js, which stays in your browser" src="docs/assets/screenshots/desktop/plugin-upsilon-en-1280.webp" width="500"> | |

The two default-installed plugins are shown above: the **UrWorld player**
(including its NBME theme, under Question bank) and the **Study tracker**
(under Notes, study tracker and plan). Both can be disabled per student —
sessions then fall back to the built-in Osler player, which always runs
official exams.

| Official plugin | Default | What it does |
|---|---|---|
| UrWorld player (`osler.urworld`) | Installed | Classic exam-style quiz player with its NBME theme, built on Osler's shared quiz core — the core records answers and results, the player only displays. Anyone can build an alternative player or quiz theme on the same core; the student picks in test settings. |
| Study tracker (`osler.study-tracker`) | Installed | Boards and planning linked to the curriculum. Its data lives in the plugin; it reads study progress only with permission. Alternative trackers can be built on the same surfaces. |
| Anki export (`osler.anki`) | Off | Send questions and flashcards to Anki Desktop through local AnkiConnect, or download an `.apkg` for mobile. Setup instructions, including the AnkiConnect download, are in Settings → Plugins and in the export dialog. |
| Webhooks (`osler.webhooks`) | Off | Send signed Osler events (HMAC-SHA256 over `timestamp.rawBody`) to your own service — n8n, a bot you host, a script — with replay from Settings. |
| Pomodoro timer (`osler.pomodoro`) | Off | Floating focus timer that stays with you while you study; durations are yours to set, separate from the study tracker. |
| Drawing pages (`osler.excalidraw`) | Off | Sketch pages inside Notes, beside text notes in the same folders. Autosaves to your account (1 MiB total for all drawings, no images or embeds); uninstalling deletes the drawings. |
| Scientific calculator (`osler.calculator`) | Off | fx-991ES PLUS as a page and a floating widget in QBank and Notes, including exams, with a cover-reference panel (constants, conversions, shortcuts). Clean-room reimplementation (Rust → WebAssembly) written from observable behaviour — no firmware file is needed, bundled, loaded or stored; see [`plugins/calculator/FIRMWARE.md`](plugins/calculator/FIRMWARE.md). |
| Notion library (`osler.notion-library`) | Off | Link published Notion pages and read them as articles in the Library (and from QBank), beside your bookmarks. Only published pages work; links are stored in your account's plugin data. |
| Google Translate (`osler.google-translate`) | Off | Translate selected text from the context menu. The selection is sent to Google only after you tap the item and confirm; it hides under paid-content copy protection. |
| Voice dictation (`osler.voice-dictation`) | Off | Dictate written answers by voice, recognised on your device with tinyASR. Nothing loads until you install it and tap the microphone; the ~31 MB speech model downloads once and is cached, and audio never leaves the device. |
| Spotlight search (`osler.spotlight`) | Off | Floating Spotlight-style search above everything (Ctrl/⌘+K): the full Osler index plus quick actions, loaded lazily only when opened. |
| My Content (`osler.my-content`) | Off | Your own questions (single/multiple choice, written, EMQ, passage) and articles in a separate section, with folders, tags and search. Added manually or imported from JSON, solved in the native QBank player, exported back to JSON. Stored only on your device (shared between accounts there, never synced); uninstalling deletes it. |
| Graphing calculator (`osler.upsilon`) | Off | Full Upsilon graphing calculator as a page and floating widget. Osler provides the shell and body; you supply only your own `epsilon.js` once in the plugin settings (a `simulator.zip` works too) — Osler does not bundle or upload it, it stays in your browser, runs isolated from your account, and is deleted on uninstall; see [`plugins/upsilon/PACKAGE.md`](plugins/upsilon/PACKAGE.md). |

Making your own: start with **[`docs/plugin-authoring.md`](docs/plugin-authoring.md)**
(step-by-step, templates per surface — pages, navigation, search,
context-menu actions, dashboard cards, quiz themes, settings, progress
read/write, signed webhooks), the contract in
[`docs/plugins.md`](docs/plugins.md), and the copyable example in
[`plugins/sample/`](plugins/sample/).

### Admin: cohort workspace

| Batch workspace | Batches & semesters |
|---|---|
| <img alt="Admin cohort workspace overview for a batch with students, content and exams" src="docs/assets/screenshots/admin/admin-dashboard-en-1280.webp" width="500"> | <img alt="Admin batches and semesters page for cohort and semester management" src="docs/assets/screenshots/admin/admin-batches-en-1280.webp" width="500"> |

| Batch content | Batch students |
|---|---|
| <img alt="Admin content studio with packs by engine for the selected batch" src="docs/assets/screenshots/admin/admin-content-en-1280.webp" width="500"> | <img alt="Admin users list with roles for the selected batch" src="docs/assets/screenshots/admin/admin-users-en-1280.webp" width="500"> |

### On a phone

| Dashboard | Study tracker | Notes |
|---|---|---|
| <img alt="Osler dashboard on a phone with bottom tab bar" src="docs/assets/screenshots/mobile/dashboard-en-390.webp" width="300"> | <img alt="Study tracker on a phone with task lanes" src="docs/assets/screenshots/mobile/study-tracker-en-390.webp" width="300"> | <img alt="Notes on a phone with folders and unfiled notes" src="docs/assets/screenshots/mobile/notes-en-390.webp" width="300"> |

<details>
<summary>More surfaces</summary>

| Flashcard study | Article reader |
|---|---|
| <img alt="Flashcard study session showing a cardiology question card" src="docs/assets/screenshots/desktop/flashcard-study-en-1280.webp" width="500"> | <img alt="Article library reading a heart-failure article with specialty sidebar" src="docs/assets/screenshots/desktop/library-en-1280.webp" width="500"> |

| Admin analytics |
|---|
| <img alt="Admin site analytics with users, sessions, published content and health" src="docs/assets/screenshots/admin/admin-analytics-en-1280.webp" width="640"> |

</details>

More detail: [full capability list](docs/overview.md) ·
[documentation index](docs/README.md) · [self-hosting guide](docs/SELF-HOSTING.md) ·
[PDF reader](docs/pdf-reader.md) · [admin guide](docs/admin-guide.md) ·
[how these images are made](docs/assets/README.md)

## Features

- **Seven toggleable engines** — quiz, bank, written, flashcard, OSCE, library, video. Disable any of them without deleting content.
- **Study tools** — spaced repetition, exam-style timed tests, instant explanations, PDF export, article reader with highlighting, OSCE simulator.
- **Sync your way** — cloud accounts (password or Google) on a Worker, plus WebRTC peer-to-peer and file backups.
- **Native-app feel** — offline content, haptics, slide transitions, safe-area layout, wake lock.
- **Yours to brand** — one `osler.config.json` controls identity, engines, themes and defaults; the desktop app automates setup and updates.
- **Plugins anyone can make** — a declarative `manifest.json` (no plugin code runs in Osler) can add pages, navigation, search entries, context-menu actions, a dashboard card, a quiz-player theme, settings, progress read/write and signed webhooks, per student with explicit consent. Install from a local ZIP by drag-and-drop or from a GitHub source. The official set (UrWorld player, study tracker, calculator, Pomodoro, Excalidraw, Notion library, Google Translate, voice dictation, Spotlight, Anki export, webhooks) is documented with screenshots in [Plugins](#plugins) above; start making your own at **[`docs/plugin-authoring.md`](docs/plugin-authoring.md)**.

Full capability list: [`docs/overview.md`](docs/overview.md). Screenshots and showcase assets: [`docs/assets/`](docs/assets/README.md).

## Quick start (development)

Requires Node.js 22 (`.nvmrc`).

```bash
npm install
npm run generate-manifests
npm run dev          # http://localhost:3000
```

Add the Worker backend with `npm run dev:full` (http://localhost:8787). Nothing requires an account — the app is usable fully offline first.

## Deploy your own instance

The complete A→Z walkthrough is **[`SELF-HOSTING.md`](docs/SELF-HOSTING.md)** ([Arabic](docs/SELF-HOSTING.ar.md)). For a shorter intro see [`docs/hosting.md`](docs/hosting.md); for cost and capacity see **[`docs/hosting-costs.md`](docs/hosting-costs.md)**.

Forking instead? Connect your own Cloudflare account once and every push to your fork's `main` deploys your instance — **[`docs/fork-deploy.md`](docs/fork-deploy.md)** ([Arabic](docs/fork-deploy.ar.md)).

Telling an agent to set up an instance? Give it **[`docs/agent-setup.md`](docs/agent-setup.md)**.
Every operational job — setup, local run, deploy, migrations, content, backup/restore, health — has instructions and a CLI in **[`docs/agent-operations.md`](docs/agent-operations.md)** (`npm run osler -- ops`).

## Documentation

The full, interlinked documentation index is **[`docs/README.md`](docs/README.md)** ([Arabic](docs/README.ar.md)). Start here for deployment, configuration, the Worker API, MCP, security and troubleshooting.

## Contributing

Pull requests are welcome — branch from `dev` and target `dev`; `main` is the released line. Start with [`CONTRIBUTING.md`](.github/CONTRIBUTING.md), agree to the [`CODE_OF_CONDUCT.md`](.github/CODE_OF_CONDUCT.md), and read [`SECURITY.md`](.github/SECURITY.md) before reporting anything security-related. Read [`AGENTS.md`](AGENTS.md) for conventions — notably, every new English UI string must ship with its Arabic translation in the same commit. See [`docs/contributing.md`](docs/contributing.md) for the development workflow and [`docs/forking.md`](docs/forking.md) for staying in sync with upstream.

## License

Osler is licensed under the standard GNU Affero General Public License version
3 only (AGPL-3.0-only). Commercial use and profit are allowed. Preserve the
copyright, licence, and attribution notices; modified versions must remain
under AGPL-3.0-only, and users of a modified network service must be offered
its Corresponding Source as required by AGPL-3.0 section 13. Copies already
obtained under the previous MIT licence keep their MIT rights. See
[`LICENSE`](LICENSE) and [`docs/licensing.md`](docs/licensing.md).
