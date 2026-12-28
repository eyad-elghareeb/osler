<p align="center">
  <img alt="Osler Logo" src="public/assets/icon.svg" width="112" height="112">
</p>

<h1 align="center">Osler</h1>

<p align="center"><strong>Medical Study Platform</strong></p>

<p align="center">
  English · <a href="README.ar.md">العربية</a>
</p>

<p align="center">
  <img alt="License" src="https://img.shields.io/badge/License-Source--available%20educational-0ea5e9?style=flat-square">
  <img alt="PWA" src="https://img.shields.io/badge/PWA-Ready-5A0FC8?style=flat-square">
  <img alt="i18n" src="https://img.shields.io/badge/i18n-EN%20%7C%20AR-10b981?style=flat-square">
</p>

Osler is an open-source medical study platform: question banks, flashcards, OSCE stations, articles and video lessons in one installable PWA, with full Arabic RTL support, optional cloud accounts and cross-device sync. It is local-first by default and can be self-hosted on the Cloudflare free tier.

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

The complete A→Z walkthrough is **[`SELF-HOSTING.md`](SELF-HOSTING.md)** ([Arabic](SELF-HOSTING.ar.md)). For a shorter intro see [`docs/hosting.md`](docs/hosting.md); for cost and capacity see **[`docs/hosting-costs.md`](docs/hosting-costs.md)**.

Forking instead? Connect your own Cloudflare account once and every push to your fork's `main` deploys your instance — **[`docs/fork-deploy.md`](docs/fork-deploy.md)** ([Arabic](docs/fork-deploy.ar.md)).

Telling an agent to set up an instance? Give it **[`docs/agent-setup.md`](docs/agent-setup.md)**.
Every operational job — setup, local run, deploy, migrations, content, backup/restore, health — has instructions and a CLI in **[`docs/agent-operations.md`](docs/agent-operations.md)** (`npm run osler -- ops`).

## Documentation

The full, interlinked documentation index is **[`docs/README.md`](docs/README.md)** ([Arabic](docs/README.ar.md)). Start here for deployment, configuration, the Worker API, MCP, security and troubleshooting.

## Contributing

Pull requests are welcome — branch from `dev` and target `dev`; `main` is the released line. Start with [`CONTRIBUTING.md`](CONTRIBUTING.md), agree to the [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md), and read [`SECURITY.md`](SECURITY.md) before reporting anything security-related. Read [`AGENTS.md`](AGENTS.md) for conventions — notably, every new English UI string must ship with its Arabic translation in the same commit. See [`docs/contributing.md`](docs/contributing.md) for the development workflow and [`docs/forking.md`](docs/forking.md) for staying in sync with upstream.

## License

Osler is licensed under the standard GNU Affero General Public License version
3 only (AGPL-3.0-only). Commercial use and profit are allowed. Preserve the
copyright, licence, and attribution notices; modified versions must remain
under AGPL-3.0-only, and users of a modified network service must be offered
its Corresponding Source as required by AGPL-3.0 section 13. Copies already
obtained under the previous MIT licence keep their MIT rights. See
[`LICENSE`](LICENSE) and [`docs/licensing.md`](docs/licensing.md).
