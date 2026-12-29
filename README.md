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

| Today's study plan | Custom question bank builder |
|---|---|
| <img alt="Today's plan mixing due reviews, weak-topic practice and new questions" src="docs/assets/screenshots/desktop/study-plan-en-1280.webp" width="500"> | <img alt="Custom Q-Bank builder: pick source packs, test mode and question count" src="docs/assets/screenshots/desktop/qbank-custom-en-1280.webp" width="500"> |

**Tutor mode with instant explanations**

<img alt="Animated: answering a clinical vignette in tutor mode and getting the explanation immediately" src="docs/assets/screenshots/desktop/qbank-session-en-1280.gif" width="880">

| Flashcards hub | Reveal and rate on mobile |
|---|---|
| <img alt="Flashcards hub with due counts, new/learning/mature breakdown and decks" src="docs/assets/screenshots/desktop/flashcards-en-1280.webp" width="500"> | <img alt="Animated: revealing a flashcard answer on mobile and rating it Good" src="docs/assets/screenshots/mobile/flashcards-en-390.gif" width="300"> |

**PDF reader with smart inking** — draw-and-hold snaps a freehand loop to a clean shape.

<img alt="Animated: circling a heading in a lecture PDF, the stroke snapping to a clean ellipse, then underlining a table row" src="docs/assets/screenshots/pdf/pdf-ink-en-1280.gif" width="880">

| PDF tools | Article library |
|---|---|
| <img alt="PDF reader toolbar with pens, chisel nib, marker, eraser, lasso and ink colours" src="docs/assets/screenshots/pdf/pdf-reader-en-1280.webp" width="500"> | <img alt="Article library reading a heart-failure article with specialty sidebar" src="docs/assets/screenshots/desktop/library-en-1280.webp" width="500"> |

| Admin: batches & semesters (cohorts) | Mobile dashboard |
|---|---|
| <img alt="Admin batches and semesters page for cohort and semester management" src="docs/assets/screenshots/admin/admin-batches-en-1280.webp" width="500"> | <img alt="Osler dashboard on a phone with bottom tab bar" src="docs/assets/screenshots/mobile/dashboard-en-390.webp" width="300"> |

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
