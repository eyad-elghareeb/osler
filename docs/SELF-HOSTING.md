# Self-Hosting Osler

Osler is open source under AGPL-3.0-only and can be self-hosted by a medical school, a residency program, a study group, an individual educator, or a commercial operator. Commercial use and profit are allowed, subject to the AGPL notice, copyleft, and source-offer duties. This guide walks you through starting a **complete instance from zero** (frontend + cloud backend + database), then white-labelling it, scaling it out, and keeping it up to date.

> **Source repository:** <https://github.com/eyad-elghareeb/osler> · **License:** GNU Affero General Public License v3.0 only (AGPL-3.0-only) — see [LICENSE](../LICENSE) and [docs/licensing.md](licensing.md)
>
> [العربية](SELF-HOSTING.ar.md) · English
>
> The deployment walkthrough in **§4** is the canonical step sequence — the desktop app's Setup Wizard automates exactly these steps, and future automation builds on the same contract.
>
> **Forking instead?** [`docs/fork-deploy.md`](fork-deploy.md) ([Arabic](fork-deploy.ar.md)) is the shorter path: connect your own Cloudflare account once, and every push to your fork's `main` builds, migrates and deploys your instance as one Worker. This guide remains the manual A→Z (Pages + Worker) and the reference for everything the push-deploy automates.

---

## 1. What you'll build

| Piece | Service | Free tier |
|---|---|---|
| **Frontend** — installable PWA | Cloudflare Pages | Unlimited requests |
| **Backend** — accounts, sync, admin API | Cloudflare Worker | 100k requests/day |
| **Database** — users, sessions, sync, telemetry | Cloudflare D1 | 500 MB/database |
| **Content storage** — managed content objects | Cloudflare R2 (optional) | 10 GB-month |

Everything runs comfortably on the free tier. The instance is local-first: students can use the app without an account, and the cloud backend only adds accounts + cross-device sync.

**Prerequisites:** Node.js 22 (`.nvmrc`), npm, Git, a [Cloudflare](https://dash.cloudflare.com/) account, and `npx wrangler login` once to authenticate the CLI.

---

## 2. Get the code

```bash
# Fork the repo on GitHub, then:
git clone https://github.com/<your-username>/osler.git
cd osler
git remote add upstream https://github.com/eyad-elghareeb/osler.git
npm install
```

The `upstream` remote lets you pull updates from the canonical repo while keeping your customisations in your fork (see §8).

---

## 3. Configure your instance

Every white-label decision lives in **`public/osler.config.json`** (schema: [`src/lib/osler/config.ts`](../src/lib/osler/config.ts); the loader merges your file over defaults, so a partial config always boots):

> **This file is not served.** It is the instance's admin document: the build projects it onto the public schema (`cloudflare/worker/src/public-config-fields.ts`) and bakes that into the bundle, and `scripts/strip-public-config.mjs` deletes the raw file from `out/`, so `GET /osler.config.json` is a 404 on a deployed instance. Keep it to branding and toggles anyway: everything the student app renders is public by nature. Real secrets (API tokens, `JWT_SECRET`, `GEMINI_ENCRYPTION_KEY`, `AUDIT_HMAC_KEY`, OAuth secrets, Turnstile's secret key) go in the Worker's environment via `wrangler secret put` - see Step 6.

| Section | Drives |
|---|---|
| `site.{name,shortName,tagline,githubRepo,organisation,supportEmail,url}` | `<title>`, PWA manifest, brand mark, About section, social previews (`site.url` = your final https origin) |
| `engines.<id>.{enabled,label,singular,color,icon}` | **Plugin system** — toggle each of the 7 folder-content engines (`quiz \| bank \| written \| flashcard \| osce \| library \| video`) plus the opt-in `exam` engine (off by default; needs the dedicated `EXAMS_DB` binding); per-engine overrides |
| `themes.{default,custom[]}` | Default theme + custom oklch palettes (all design tokens) |
| `cloud.{enabled,apiUrl,turnstileSiteKey,syncQbank,syncFlashcards}` | Cloud backend + cross-device sync — `cloud.apiUrl` is your Worker URL (set it in Step 7 below) |
| `defaults.{view,language,quiz,ai,sync}` | Defaults applied on first use |
| `contentOrder` | Manual folder/pack ordering written by the Content Studio |

**Engine plugins are admin-controlled**: the instance admin decides which of `quiz | bank | written | flashcard | osce | library | video` ship; end users see read-only badges. Disabling an engine hides it and skips its content loading — nothing is deleted. Exams are the opt-in eighth toggle, off by default: `engines.exam.enabled` is `false` in `DEFAULT_CONFIG`, because exam packs are cloud-scheduled through `/v1/exams/*` and need the dedicated `EXAMS_DB` D1 binding (no core-DB fallback). The shipped `public/osler.config.json` is the maintainer instance config and enables exams (`true`) as its baked fallback, so a fork must set it `false` until that binding and its migrations exist, then turn it on; until then the exam surfaces stay hidden instead of erroring.

You can hand-edit the file, or use the desktop app's **Config Editor** / **Setup Wizard** (§5).

**Lab reference values are configured separately**, not in `osler.config.json`. An instance ships its own copy at **`public/osler-content/labs/labs.json`** (the manifest generator ignores the folder, so it rides along with your content tree without touching the content pipeline). The file is an *upsert overlay* over the built-in defaults (`src/lib/osler/labs.ts`) — items match on trimmed `name`, omitted fields keep the built-in value, and anything failed-shape is skipped with a console warning rather than breaking the panel:

```json
{
  "schemaVersion": 1,
  "labels": { "chem": "Clinical Chemistry" },
  "categories": {
    "chem": {
      "enabled": false,
      "items": [
        { "name": "Sodium (Na)", "range": "135–145 mEq/L", "note": "…", "units": [{ "label": "mEq/L", "range": "…" }, { "label": "mmol/L", "range": "…" }] },
        { "name": "My Lab", "range": "…" },
        { "name": "Troponin I", "remove": true }
      ]
    }
  }
}
```

No file at all → the built-in defaults render. Removing the file on a live instance → a 404 retires the offline cache (kept from the last successful fetch) so the defaults stand.

---

## 4. Deploy a full instance A → Z (Cloudflare, free tier)

Each step below lists its command, the files it touches, and how to verify it. Steps are ordered so the instance is never half-configured.

### Step 1 — Authenticate and pick your names

```bash
npx wrangler login         # opens the browser; authorize your Cloudflare account
```

Choose:
- **Pages project name** → your frontend URL becomes `https://<name>.pages.dev` (used in step 3 and step 8).
- The Worker name defaults to `osler-cloud` (`cloudflare/worker/wrangler.toml` → `name`) — rename it here if you deploy multiple instances; your backend URL becomes `https://<worker-name>.<account-subdomain>.workers.dev` (the subdomain is shown after the first deploy in Step 4).

### Step 2 — Create the core database

```bash
cd cloudflare/worker
npx wrangler d1 create osler-cloud
```

Copy the returned `database_id` into `cloudflare/worker/wrangler.toml`:

```toml
[[d1_databases]]
binding = "DB"
database_name = "osler-cloud"
database_id = "<paste-the-uuid-here>"
```

**Verify:** `npx wrangler d1 list` shows `osler-cloud`.

> R2 (optional, for the web-admin content workflow): `npx wrangler r2 bucket create osler-content` — the binding already exists in `wrangler.toml`. Skip it if you only ship static content packs; the content routes answer 503 `Content storage not configured` without it.

### Step 3 — Point the Worker at your frontend

In `cloudflare/worker/wrangler.toml` → `[vars]`:

```toml
ALLOWED_ORIGIN = "https://<name>.pages.dev"   # exact origin of your frontend
WORKER_URL      = "https://osler-cloud.<account-subdomain>.workers.dev"
```

`ALLOWED_ORIGIN` is enforced for CORS — a mismatch means every browser request fails. `WORKER_URL` backs Google OAuth callbacks and transactional email; set it now and correct the subdomain after the first deploy if needed.

### Step 4 — Bootstrap the Worker on a fresh instance

```bash
npx wrangler deploy     # one-time bootstrap: creates the Worker before the secret gate can inspect it
```

The first plain deploy creates the Worker so Wrangler can list and set its secrets. Until
`GEMINI_ENCRYPTION_KEY` is configured, every request returns HTTP 503, including health and
login. This is only the first-deploy bootstrap; use the gated command in Step 6 for later deploys.

### Step 5 — Apply the database migrations

```bash
npm run db:migrate          # core database: accounts, sessions, sync metadata, audit
npm run db:migrate:exams    # exams database (skip only if you left EXAMS_DB unbound)
```

A fresh instance has no tables at all, so the Worker cannot serve a single request
until these run: the first login or admin `UPDATE users` fails on a missing table.
Run both from `cloudflare/worker/` (where the scripts live), core first, and run
them again for every later release **before** redeploying the Worker.

**Verify:** `npx wrangler d1 migrations list osler-cloud --remote` lists every
migration as applied.

### Step 6 — Set required secrets and deploy the Worker

```bash
npx wrangler secret put JWT_SECRET              # REQUIRED — openssl rand -base64 32
npx wrangler secret put GEMINI_ENCRYPTION_KEY    # REQUIRED — 32 random bytes, base64url
npm run deploy                                  # checks GEMINI_ENCRYPTION_KEY exists, then deploys
```

**Verify:** `curl https://<worker-url>/v1/health` → `{"ok":true,...}`.

Generate `GEMINI_ENCRYPTION_KEY` as 32 random bytes encoded as base64url (for example,
`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`) and never
commit its value. For every later release, run `npm run deploy`; it refuses to deploy if the
required secret is missing. Apply database migrations separately using the confirmed sequence
in [`docs/deployment.md`](deployment.md) before enabling the instance for students.

Optional secrets (set later, each documented in [`docs/environment.md`](environment.md)): `AUDIT_HMAC_KEY` (tamper-evident audit chain), `TURNSTILE_SECRET_KEY` (bot protection — then set `TURNSTILE_ENABLED = "true"` in `[vars]`), `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` (Google Sign-In — the desktop app's wizard can configure these for you), `CF_ANALYTICS_TOKEN` (live quota panel; add **D1 → Read** to that token for measured storage numbers).

**Transaction email (password-reset / verification)** needs one of two providers:

- **Gmail relay (no domain needed)** — deploy the standalone worker in `cloudflare/email-worker/` with a Gmail App Password, then set `EMAIL_WORKER_URL` + `EMAIL_WORKER_TOKEN` on this Worker. Full walkthrough: [`cloudflare/email-worker/README.md`](../cloudflare/email-worker/README.md).
- **Resend** (branded domain) — `RESEND_API_KEY` + `EMAIL_FROM` secrets.

With neither configured, the app works but reset/verification emails are not sent.

### Step 7 — Point the frontend at the Worker

In `public/osler.config.json`:

```jsonc
"cloud": {
  "enabled": true,
  "apiUrl": "https://osler-cloud.<account-subdomain>.workers.dev",
  "syncQbank": true,
  "syncFlashcards": true
}
```

`cloud.apiUrl` is the recommended way to set the backend URL (it wins over the `NEXT_PUBLIC_CLOUD_API_URL` env var and can be changed post-build in the desktop app without rebuilding).

### Step 8 — Build and deploy the frontend

```bash
npm run generate-manifests     # only needed after adding/removing content packs
npm run build                  # static export → out/
npx wrangler pages deploy out --project-name <name>
```

(Or edit the `deploy:pages` script in the root `package.json` to your project name and run `npm run deploy:pages`.)

**Verify:** open `https://<name>.pages.dev` — the app loads, and Settings → Sync shows the cloud backend as available.

### Step 9 — Create the first admin

Admin is **not** granted at registration. Register through the app (`/login` → create account), then promote yourself:

```bash
npx wrangler d1 execute osler-cloud --remote \
  --command "UPDATE users SET role = 'admin' WHERE username = '<your-username>' COLLATE NOCASE;"
```

**Verify:** reload the app — the admin panel appears in the navigation.

### Step 10 — Verify the whole stack

- [ ] `GET /v1/health` returns `ok`
- [ ] Register + login works (password reset email needs the optional Resend setup)
- [ ] Answer a quiz question with two devices / browsers signed into the same account — progress syncs (the second device pulls within seconds via the realtime hub)
- [ ] Admin → Analytics renders; the **Cloudflare Free Tier** panel shows your quotas

### Step 11 — Optional scale-out and integrations

- **D1 sharding (~2.5 GB sync pool)** — when sync data grows: `npm run db:shard` creates six sync shard databases + a telemetry database, migrates every user's rows into their shard, and activates the bindings; deploy again, then `npm run db:shard -- --prune`. Details: [`cloudflare/worker/README.md`](../cloudflare/worker/README.md) → "D1 sharding". Uses 8 of the 10 free-tier database slots.
- **Turnstile, Google Sign-In, email, live quota panel** — each is a secret + a config flip; exact steps in [`docs/environment.md`](environment.md) and [`docs/cloudflare-backend.md`](cloudflare-backend.md).
- **Custom domain** — attach it to the Pages project, update `ALLOWED_ORIGIN` (step 3) + `site.url`, and redeploy both sides.

---

## 5. The desktop app (automates §3–§4)

The desktop app in [`native-instance-manager/`](../native-instance-manager/) is an
**instance generator and manager**: it wraps the manual steps above into guided
flows and adds the post-deploy finishing touches (Google Sign-In secrets,
first-admin promotion, backend health check). It is a Rust window with no
webview, installed for the current user from the release page.

| Screen | What it does |
|---|---|
| **Instance Generator** | 5-step A-to-Z generator (prerequisites → identity & engines → Cloudflare config incl. optional Google Sign-In → automated deployment pipeline → finish setup), prerequisite checks that install what this computer can install and name the manual step for what it cannot, D1/R2/Worker/Pages provisioning with `JWT_SECRET` management, and 1-click deploys |
| **Instance Updater** | compares an instance with an upstream checkout or release, previews file diffs, snapshots into `.osler-backup/`, merges core updates while protecting your content, branding and secrets, and rolls back |
| **Migrations** | reads a D1 database's status and saves a restore point; the controls that would change a live database refuse on purpose in 0.6.0 and say why |

```bash
cd native-instance-manager
cargo run --release           # development
```

The `osler` command line ships in the same folder as the window. It is not on
PATH: run it from there, as [`docs/cli.md`](cli.md) describes.

Content authoring is intentionally **not** part of the admin app — do it in the deployed web app or your editor of choice.

---

## 6. Themes

Osler ships 14 curated palettes in code (`src/lib/osler/themes.ts`) beside the built-in dark/light; pick one with `themes.default`. A non-empty `themes.custom[]` in the config **replaces** that set with your own brand palettes (absent/empty keeps the built-ins). Each entry has `id`, `name`, `variant` (`"dark"` | `"light"`), and optional oklch overrides for the design tokens declared on `CustomThemeConfig` in `src/lib/osler/themes.ts` — core (`primary`, `background`, `foreground`, `border`, `ring`, …), surfaces (`card`, `popover`, `secondary`, …), status (`success`, `warning`, `info`, `destructive`), and the `sidebar*` tokens. Leave `accent` alone: it is the neutral hover/focus wash inherited from the variant base, paints at full opacity, and a brand hue there turns every hover into a solid block of colour — a palette's identity belongs on `primary` / `primaryBright`. The provider injects one CSS rule per theme scoped to `.theme-<id>`, so existing `.dark`/`.light` checks keep working. See [`docs/hosting.md`](hosting.md) for a filled-in example.

---

## 7. Adding content

Content lives in `public/osler-content/` in category folders:

```
public/osler-content/
├── qbank/           ← quiz / bank / written (JSON, type auto-detected from file keys)
├── flashcard/       ← flashcard (JSON)
├── osce/            ← osce (JSON)
├── library/         ← library (Markdown with YAML frontmatter)
└── videos/          ← video (JSON)
```

Branch folders group; leaf folders hold one or more merged JSON files. After adding or removing content:

```bash
npm run generate-manifests
```

Every pack can declare `lang: "en" | "ar"` so content renders RTL inside an English UI shell and vice versa. Full spec: [`AGENTS.md`](../AGENTS.md) → "Content system".

---

## 8. Keeping your instance up to date

**Option A — the desktop app's Instance Updater (recommended):** open the Instance Manager → **Check for Updates**. It previews file diffs, snapshots your instance into `.osler-backup/`, merges core updates while protecting your content, branding, and secrets, and supports 1-click rollback.

**Option B — Git:**

```bash
git fetch upstream
git merge upstream/main
# resolve conflicts in osler.config.json (usually keep yours)
git push origin main
```

After pulling backend changes, re-run `npm run db:migrate` (and `npm run db:migrate:shards` if sharded) before redeploying the Worker. The `osler.config.json` schema is versioned; the loader migrates old configs forward automatically.

---

## 9. Branding checklist

- [ ] `site.name`, `site.shortName`, `site.tagline`, `site.githubRepo`, `site.organisation`, `site.url`
- [ ] Toggle `engines` to your audience's needs
- [ ] Add a custom theme in `themes.custom` with your brand colours
- [ ] Set `defaults.language.ui` to your audience's primary language
- [ ] Replace `public/assets/icon.svg`, `favicon.png`, and the PWA icons (`192`, `512`, maskable, apple-touch)
- [ ] (Optional) Edit `public/manifest.webmanifest`
- [ ] Add content under `public/osler-content/` + `npm run generate-manifests`
- [ ] Deploy (§4) and promote the first admin (§4 step 9)

---

## 10. Getting help

- **Source & issues:** <https://github.com/eyad-elghareeb/osler>
- **Full documentation:** [`docs/`]() — hosting, deployment runbooks, security, admin guide, API reference, environment variables, troubleshooting
- **Worker internals & sharding:** [`cloudflare/worker/README.md`](../cloudflare/worker/README.md)
- **Conventions:** [`AGENTS.md`](../AGENTS.md)

Pull requests are welcome — please follow the conventions in `AGENTS.md`, especially the rule that every new English string lands with its Arabic translation in the same commit.
