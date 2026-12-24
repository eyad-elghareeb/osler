# Osler architecture

How Osler is put together, and why. This document describes the system as it
exists on `dev`; for setup see [SELF-HOSTING.md](../SELF-HOSTING.md), for the
HTTP surface see [api-reference.md](api-reference.md), and for the threat model
see [security.md](security.md).

Osler is a self-hostable medical study platform. One deployment serves one school, and can host several
cohorts (batches) with isolated content, search, exams and cache
(see [cohort-tenancy.md](cohort-tenancy.md)): students drill questions, flashcards, written answers, OSCE
simulations, articles and videos; staff author and publish content; an
operator deploys and upgrades the instance. It is designed to run on
Cloudflare's free tier, work offline as an installable PWA, and speak English
and Arabic (full RTL) throughout.

## System context

```mermaid
flowchart LR
    student([Medical student])
    staff([Staff / content admin])
    operator([Instance operator])
    agent([Content agent via MCP])

    subgraph instance["One Osler instance"]
        site["Student site<br/>Next.js static export PWA"]
        worker["osler-cloud Worker<br/>auth · sync · content · admin · exams · MCP · AI proxy"]
    end

    cf[("Cloudflare<br/>Pages · D1 · R2 · Durable Objects")]
    google["Google OAuth"]
    gemini["AI providers<br/>Gemini and others"]
    email["Email provider"]

    student --> site
    staff --> site
    agent --> worker
    operator -->|"native Instance Manager"| cf
    site -->|"HTTPS /v1/*"| worker
    worker --> cf
    worker -.->|"OAuth start/callback"| google
    worker -.->|"AI proxy"| gemini
    worker -.->|"login codes, invites"| email
```

The key shape: **the student site is static**. There is no application
server rendering pages. Everything dynamic — accounts, sync, content
delivery, exams, admin — goes through one Cloudflare Worker, `osler-cloud`
(`cloudflare/worker/`). An instance can also run with no cloud at all:
content baked into the static export, progress stored only on the device.

## Components

```mermaid
flowchart TB
    subgraph client["Client (browser / installed PWA)"]
        app["Next.js 16 app<br/>React 19 · TypeScript · Tailwind 4"]
        engines["Study engines<br/>quiz · bank · written · flashcard<br/>OSCE · library · video (+ exams)"]
        storage["Storage wrapper<br/>localStorage + IndexedDB"]
        sw["Service worker<br/>offline shell + content cache"]
        app --> engines
        engines --> storage
        app --> sw
    end

    subgraph edge["Cloudflare edge"]
        pages["Pages<br/>static export in out/"]
        worker["osler-cloud Worker<br/>cloudflare/worker/src"]
        aiw["ai-worker (optional)<br/>cloudflare/ai-worker"]
        emailw["email-worker (optional)<br/>cloudflare/email-worker"]
        hub["Durable Objects<br/>UserSyncHub · RateWindow · VoiceRelay"]
        worker --> hub
        worker -.->|"service binding"| aiw
        worker -.->|"SMTP relay URL + token"| emailw
    end

    subgraph data["Data"]
        db[("D1 core DB<br/>accounts, content index, admin")]
        examsdb[("D1 exams DB<br/>scheduled exams, attempts")]
        syncdb[("D1 sync shards (optional)<br/>per-user progress docs")]
        telemetry[("D1 telemetry (optional)")]
        r2[("R2 bucket<br/>content packs and assets")]
    end

    subgraph native["Operator machine"]
        manager["Native Instance Manager<br/>Rust/egui, no webview"]
        core["crates/osler-core<br/>deploy · migrations · backup · upgrade"]
        manager --> core
    end

    app -->|"static assets"| pages
    worker -.->|"or ASSETS binding (worker-only hosting)"| app
    app -->|"HTTPS /v1/*"| worker
    worker --> db
    worker --> examsdb
    worker -.-> syncdb
    worker -.-> telemetry
    worker --> r2
    core -->|"wrangler / Cloudflare API"| edge
    core -->|"migrations, backups"| data
```

### Student site (`src/`)

Next.js 16 static export (`output: 'export'`) to `out/`, React 19,
TypeScript, Tailwind CSS 4, shadcn/ui primitives. Because the export is
static, routing is file-based under `src/app/(app)/` and content selection
uses query parameters rather than server routes.

Seven toggleable engines, switched per instance in `public/osler.config.json`
(disabled engines disappear from the UI and stop loading content; nothing is
deleted):

| Engine | What it does |
| --- | --- |
| Quiz | MCQ drilling — timed/tutor modes, navigator, explanations, PDF export |
| Bank | Passage-based question sets, mixed MCQ + written |
| Written | Short-answer prompts, rubric review, photo mode with OCR |
| Flashcard | Spaced repetition, cloze cards, subdecks, Anki export |
| OSCE | Clinical simulator — AI voice, hidden profiles, rubrics |
| Library | Article reader — TOC, highlighting, notes, Mermaid diagrams |
| Video | Lectures and clinical skills playback |

An eighth, opt-in **Exams** engine serves cloud-scheduled exam packs through
`/v1/exams/*` with the answer key stripped; exam packs never publish to the
student content routes.

All user/progress data goes through a storage wrapper
(`src/lib/osler/` storage modules) over `localStorage` and IndexedDB —
components go through it (a small audited baseline of exceptions exists,
e.g. theme bootstrapping). That single seam is what makes sync,
backup export, and account switching possible. A service worker
(`src/sw.ts`, built by `scripts/build-sw.js`) caches the app shell and
downloaded content so a student can keep studying offline.

`public/osler.config.json` is an **admin document**, not a public one: it
drives branding, engines, themes and cloud settings, and only a public
projection is exposed: baked at build time and served live from
`/v1/config` through an allowlist over the R2 copy.
No secrets belong in it.

### The Worker (`cloudflare/worker/`)

One Worker, `osler-cloud`, is the entire backend. Its source is split by
concern (`auth`-adjacent modules, `content*.ts`, `admin*.ts`, `exams.ts`,
`mcp/`, `ai*.ts`, `qid-index.ts`, …) behind a single entry point
(`src/index.ts`). Responsibilities:

- **Auth and identity** — email/password accounts, Google OAuth, login
  codes, guest credentials, invites and access control, entitlements/plans.
- **Sync** — per-user progress documents stored in D1 (optionally sharded
  across `DB_SYNC_1..6`), with a `UserSyncHub` Durable Object for realtime
  fan-out.
- **Content** — serving packs and assets from R2, the content pipeline
  (staging, validation, publish), pack access rules, search, and the qid
  index (below).
- **Admin** — user management, content studio endpoints, analytics, instance
  health/version, email tooling.
- **Exams** — scheduling, delivery with stripped answer keys, attempts and
  grading, in a separate D1 database.
- **MCP server** — scoped tools so content agents can author packs and
  upload assets without a browser session.
- **AI proxy** — policy, budgets and provider routing for the assistant,
  written grading and OSCE voice; can delegate to the optional
  `ai-worker` over a service binding so AI traffic has its own limits.
- **Email** — login codes and invites, directly or via the optional
  `email-worker`/queue.
- **Cron** — hourly and nightly jobs (`crons` in `wrangler.toml`) for
  scheduled publish/unpublish, search/qid index refresh,
  question stats, exam sweeps, session cleanup, daily rollups and
  account-deletion reconciliation.

Optional bindings degrade gracefully: without sync shards everything stays in
the core DB; without `AI_SERVICE`, AI routes answer 503 "AI is not
configured" (the models list returns empty instead); without the config-cache KV the Worker reads R2 directly.

### Native Instance Manager (`native-instance-manager/`, `crates/osler-core/`)

The operator's desktop app: Rust with an egui UI and **no webview** (it
replaced the retired Tauri admin app). The GUI is thin; the work lives in
`crates/osler-core` — instance creation, config editing, deploys, D1
migrations and backups, R2 indexing, health checks, and the upgrade runner
that pulls a new Osler release and redeploys an instance. Content-backup
credentials live in the OS credential vault (Windows Credential Manager /
macOS Keychain), never in files. The same core also backs the `osler`
command line.

### `lite/`

An undeployed Q-Bank Lite experiment. It is not part of a running instance.

## Data and migrations

```mermaid
erDiagram
    ACCOUNT ||--o{ SYNC_DOC : owns
    ACCOUNT ||--o{ EXAM_ATTEMPT : submits
    EXAM ||--o{ EXAM_ATTEMPT : receives
    PACK ||--o{ QUESTION : contains
    QUESTION }o--o| QID_INDEX_FILE : "listed in R2 qid-index.json"
    ACCOUNT {
        string id
        string email
        string role "student / content_admin / admin"
        string plan
    }
    SYNC_DOC {
        string account_id
        string doc_key
        string payload "progress JSON"
        int updated_at
    }
    PACK {
        string slug
        string engine
        string manifest "in R2"
    }
    QUESTION {
        string qid "stable id"
        string pack_slug
        string body "in R2 pack file"
    }
    EXAM {
        string id
        string schedule
        string schedule_window
    }
    EXAM_ATTEMPT {
        string exam_id
        string account_id
        string answers
        string answer_key "pinned on attempt, never sent pre-submit"
        string score
    }
```

(Simplified: real schemas live in the migration folders.)

Four migration streams in
`cloudflare/worker/` (up to nine D1 bindings with all sync shards):

| Database | Binding | Migrations | Holds |
| --- | --- | --- | --- |
| Core | `DB` | `migrations/` (43) | Accounts, sessions, content index, admin, entitlements |
| Exams | `EXAMS_DB` | `migrations-exams/` (5) | Scheduled exams, attempts, grading |
| Sync shards | `DB_SYNC_1..6` (optional) | `migrations-sync/` (3) | Per-user progress documents, sharded for free-tier headroom |
| Telemetry | `DB_TELEMETRY` (optional) | `migrations-telemetry/` (8) | Analytics events |

Content itself — pack JSON, images, article bodies — lives in the R2 bucket
(`CONTENT` binding); D1 holds the index and metadata. There is deliberately
no core-DB fallback for the exams binding: a missing `EXAMS_DB` fails loudly
instead of silently writing exam data into the wrong database.

> **Ordering trap:** on a brand-new exams database, run the migrations
> *before* the Worker first reaches it. The Worker's runtime self-heal
> creates tables that then collide with migrations 0001/0002/0003/0005.

## Content flow: packs and qid

Content is folder-based JSON packs plus Markdown articles. Authors (staff in
the admin studio, or agents over MCP) stage content; the pipeline validates
and publishes it to R2; the site downloads packs on demand and caches them
for offline use.

When a cloud instance cannot refresh a category manifest from the Worker —
a 5xx, an auth failure, no answer at all, or an unparseable body — the
client falls back to the bundled local manifest so studying continues
(offline-first). That substitution is recorded by the loader
(`getCategoryTreeFallback` in `src/lib/osler/content.ts`) and named in the
UI: every hub sharing the loader — Q-Bank, Flashcards, OSCE, Videos,
Library, the PDFs shelf, and the Learn counts — shows the one non-blocking
"couldn't refresh from the server" notice (`StaleTreeBanner`) over the
local list, with a retry that forces a real refresh past the session cache
and never evicts the local tree if it fails again. The notice also renders
inside an open folder layer (which covers the hub home it would otherwise
sit on) and over the Dashboard aggregates that read the same manifests, so
no surface presents the local catalogue's lists or counts as the server's. A remote 404 is not a
stale fallback — it means the category is not published on that instance,
and the bundled tree is then the content by design. A cold load where both
the remote and local manifests fail still shows the full
content-unavailable error state instead of an empty hub.

Questions can carry a stable **qid** (those without one get a
`path#item-id` alias). The qid index is a `qid-index.json` file in R2 next
to each category's packs, rebuilt with the search index and refreshed by
cron for dirty categories. It powers "Build from IDs" in Q-Bank: the client
fetches the index file through the content route and resolves qids to
pack/question locations.

```mermaid
sequenceDiagram
    actor Author as Staff / MCP agent
    participant W as osler-cloud Worker
    participant R2 as R2 bucket
    participant DB as D1 core
    actor Student
    participant Site as Student site (PWA)

    Author->>W: stage pack (admin studio or MCP)
    W->>W: validate schema, qids, assets
    Author->>W: publish
    W->>R2: write pack files + manifest
    W->>DB: update content index
    Note over W,R2: qid/search index rebuilt async (cron)
    Student->>Site: open Q-Bank hub
    Site->>W: GET manifest / pack list
    W-->>Site: packs the account may access
    Site->>W: GET pack file
    W->>R2: read pack
    W-->>Site: questions (answer key per engine rules)
    Site->>Site: cache pack for offline study
```

## Auth and sync flow

Students can study as guests with purely local progress, or sign in
(email/password, Google OAuth, or login code) to sync across devices.
Refresh tokens live in `localStorage`, which is why XSS impact is treated as
high (see security boundaries below).

```mermaid
sequenceDiagram
    actor Student
    participant Site as Student site
    participant W as osler-cloud Worker
    participant DB as D1 (core / sync shards)
    participant Hub as UserSyncHub (Durable Object)

    Student->>Site: sign in (email, Google, or login code)
    Site->>W: POST /v1/auth/*
    W->>DB: verify account, create session
    W-->>Site: access + refresh tokens
    Student->>Site: answer questions (offline-capable)
    Site->>Site: write progress via storage wrapper
    Site->>W: push sync docs when online
    W->>DB: store docs (sharded by account)
    W->>Hub: notify account's other devices
    Hub-->>Site: realtime update on second device
```

Sync is document-based: each progress area is a JSON document keyed by
account and kind, merged per record with type-specific timestamps,
optimistic concurrency (409 on conflict), and large documents segmented
and gzip-compressed. Besides cloud sync there
are manual transports — `.osler-backup` file export/import — for instances
or students without accounts.

## Exam flow

```mermaid
sequenceDiagram
    actor Staff
    participant W as osler-cloud Worker
    participant EDB as D1 exams DB
    actor Student
    participant Site as Student site

    Staff->>W: schedule exam pack + window
    W->>EDB: store exam (answer key stays server-side)
    Student->>Site: open exam in its window
    Site->>W: GET /v1/exams/*
    W->>EDB: load exam, strip answer key
    W-->>Site: questions only, timer rules
    Student->>Site: answer under timer
    Site->>W: submit attempt
    W->>EDB: grade against key, store attempt
    W-->>Site: score + review (when released)
```

The two things that must never feel wrong here are the **timer** and the
**answer key**: the key never reaches the client before submission, and exam
packs never publish to the student content routes.

## Build, gates, deploy

```mermaid
flowchart LR
    dev["dev branch"] --> prebuild["prebuild<br/>manifests + checks"]
    prebuild --> build["next build<br/>static export to out/"]
    build --> pages["Cloudflare Pages"]
    worker_src["cloudflare/worker"] --> wrangler["wrangler deploy"]
    wrangler --> worker["osler-cloud Worker"]
    migrations["D1 migrations"] -->|"run before first Worker hit"| d1[("D1 databases")]
    pages --> instance["Running instance"]
    worker --> instance
    d1 --> instance
```

- `npm run build` runs the prebuild chain (audits,
  unit-style script tests), the Next static export, config stripping, and
  claim linting. CI generates manifests as its own step, then runs lint,
  typecheck, build, worker and email-worker tests, native cargo tests and
  a Playwright UI suite. (`build:checks` runs in `merge:dev`, not CI.)
- Merges to `dev` go through `npm run merge:dev`, which runs the gates
  locally and restores `dev` on failure; `main` is the released line.
- A running instance is Pages (site) + Worker + D1/R2 bindings — or
  worker-only hosting, where the Worker serves the static export itself
  through an ASSETS binding — created and
  upgraded by the native Instance Manager or the documented manual steps in
  [deployment.md](deployment.md).

## Security boundaries and known limits

- **Static site, dynamic Worker.** The site holds no secrets; every
  privileged decision (pack access, exam keys, admin actions) is re-checked
  in the Worker.
- **Sync is not end-to-end encrypted**, and `.osler-backup` files are not
  encrypted. Refresh tokens in `localStorage` mean an XSS bug is an account
  compromise — content rendering is sanitized accordingly.
- **Per-colo cache:** content assets cached at one Cloudflare colo can stay
  stale at other colos until TTL expiry after a publish. This exposure is
  known and accepted for now.
- **Free-tier ceilings** shape the design: sharded D1, self-imposed write
  caps, and a live quota panel keep an instance inside Cloudflare's free
  limits (see [hosting-costs.md](hosting-costs.md)).
- **Operator credentials** (content backup, upgrade runner) live in the OS
  credential vault on the operator's machine, not in the repo or config.

## Where things live

```
src/                        Student site (Next.js static export)
├── app/                    Routes under (app)/, admin/, nbme/, login
├── components/osler/       App components (engines, shell, admin, sync)
├── components/ui/          shadcn/ui primitives
└── lib/osler/              Storage, content, sync, pdf, i18n, grading
cloudflare/worker/          osler-cloud Worker + D1 migrations
cloudflare/ai-worker/       Optional AI service Worker
cloudflare/email-worker/    Optional email Worker
native-instance-manager/    Operator desktop app (Rust/egui)
crates/osler-core/          Shared operator core (deploy, backup, upgrade)
public/osler.config.json    Instance config (admin document)
public/osler-content/       Baked-in content for no-cloud instances
scripts/                    Manifest, build, audit and deploy helpers
docs/                       This documentation set
lite/                       Undeployed Q-Bank Lite experiment
```
