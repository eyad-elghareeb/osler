# Project overview

A single place for the capability, technology and repository details that used to crowd the root [README](../README.md). For setup, start with [SELF-HOSTING.md](SELF-HOSTING.md); for hosting choices and cost, see [hosting-costs.md](hosting-costs.md).

English · العربية *(translation in progress — [contribute](contributing.md#translating-documentation))*

## Engine plugins

Each engine is a toggleable plugin in `public/osler.config.json`. Disabled engines disappear from the UI and stop loading content — nothing is deleted. See [configuration](environment.md) and the [config schema](../src/lib/osler/config.ts).

| Engine | What it does |
|--------|--------------|
| **Quiz** | Standard MCQ — timed/tutor modes, navigator, split-pane explanations, PDF export |
| **Bank** | Passage-based question sets |
| **Written** | Short-answer prompts with rubric review and photo mode (camera capture + Gemini OCR) |
| **Flashcard** | Spaced repetition — basic + Anki-style cloze cards, subdecks, Anki export |
| **OSCE** | Clinical simulator — AI voice interaction, hidden profiles, rubrics, scoring |
| **Library** | Article reader — specialty TOC, highlighting, notes, Mermaid diagrams |
| **Video** | Lectures & clinical skills — YouTube/Plyr player, Invidious support, wake lock |

There is also an opt-in **Exams** plugin (`engines.exam.enabled`, off by default in `DEFAULT_CONFIG`; the shipped `public/osler.config.json` is the maintainer instance config and enables it, and it needs the dedicated `EXAMS_DB` binding). Exam packs are cloud-scheduled and served through `/v1/exams/*` with the answer key stripped — they never publish to the student content routes.

## Platform capabilities

- **Cross-device sync** — cloud accounts (email/password + Google OAuth) on a Cloudflare Worker + D1 backend, plus P2P (WebRTC) and file-backup transports.
- **Free-tier aware** — sharded D1 storage (~2.5 GB sync pool), self-imposed write caps and a live quota panel. Details: [hosting-costs.md](hosting-costs.md), [cloudflare-analytics.md](cloudflare-analytics.md).
- **PDF export engine** — jsPDF with multi-style layouts and full Arabic BiDi/shaping.
- **Full Arabic RTL** — UI language decoupled from content language; per-pack content languages.
- **AI assistant** — Gemini-powered Q&A, written-answer grading and photo OCR (users bring their own key).
- **Native-app feel** — installable PWA: slide transitions, haptics, wake lock, safe-area layout, offline content cache.
- **White-label ready** — one config file drives branding, plugins, themes and defaults; 14 curated palettes beside the built-in dark/light, replaceable wholesale by a non-empty `themes.custom` oklch set.

## Tech stack

| Layer | Technology |
|-------|------------|
| Frontend | Next.js 16 (static export) · React 19 · TypeScript 6 · Tailwind CSS 4 · shadcn/ui · framer-motion |
| Backend | Cloudflare Workers · D1 (shardable SQL) · R2 (content storage) · Durable Objects (realtime sync) |
| Content | Folder-based JSON packs + Markdown articles (`remark`/`rehype`), manifest-generated |
| PDF | jsPDF v4 + bidi-js (Arabic BiDi & shaping) |
| i18n | Custom flat-dictionary system (en/ar) + RTL |
| Sync | Cloud (Workers/D1) · PeerJS WebRTC + MQTT · `.osler-backup` files |
| AI | Gemini API (configurable model, user-supplied key) |
| Desktop app | Rust, no webview (`native-instance-manager/`) — instance generator, config editor, deploy pipelines, updater, Migrations, and the `osler` command line |

## Repository layout

```
src/                        Next.js app (App Router, components, hooks, lib)
├── app/                    Static route files under (app)/ + login; content selection uses query params
├── components/osler/       App components (studios, shell, admin, sync panels)
├── components/ui/          shadcn/ui primitives
├── hooks/                  Shared React hooks
└── lib/osler/              Business logic (storage, content, sync, pdf, i18n, native/)
public/osler-content/       Folder-based content (qbank/, flashcard/, osce/, library/, videos/)
public/osler.config.json    Instance configuration (branding, plugins, themes, cloud)
cloudflare/worker/          Cloudflare Worker backend (D1 + R2 + realtime hub + cron)
native-instance-manager/    Desktop app (Rust): wizard, generator, config editor, updater
scripts/                    Manifest generation, build and deploy helpers
docs/                       Full documentation set
```

The full development conventions and directory contract live in [AGENTS.md](../AGENTS.md); contributor workflow is in [contributing.md](contributing.md).
