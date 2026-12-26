# Cloudflare full setup — instructions for an agent with computer use

This is the complete, step-by-step runbook for an **AI agent that has a
browser and a terminal** (computer use) to take a brand-new user from
nothing to a working Osler instance on Cloudflare: account, databases,
storage, secrets, Worker, frontend, domain, optional integrations, first
admin, first content, and smoke tests.

English · العربية *(translation in progress)*

It is written as agent instructions. Every step says:

- **Do** — the exact command to run or the exact clicks to make;
- **Expect** — what the agent should see if it worked;
- **Verify** — how to prove it, not just believe it;
- **User only** — the parts the human must do themselves. The agent stops
  and hands over at those points; it never improvises around them.

The canonical human guide is [SELF-HOSTING.md](../SELF-HOSTING.md) §4;
this page expands it with the browser steps, the decision points, and the
traps. Where the two disagree, the code wins — and this page says so
where it found a disagreement (see [Known traps](#known-traps-read-before-you-start)
and [What is verified, and what is not](#what-is-verified-and-what-is-not)).

## Hard rules — read first, obey throughout

1. **Only ever touch the user's own, brand-new instance.** Every command
   in this runbook creates or configures resources in the Cloudflare
   account the user just created (or explicitly named as theirs for this
   setup). Never point a command, a migration, or a deploy at an instance
   someone else operates, and never reuse a database, bucket, or Worker
   name that already holds someone's data. If a name you were about to
   create already exists in the account and you did not create it in this
   session, **stop and ask** — that is somebody's instance, not a
   shortcut. (The same rule is in
   [agent-operations.md](agent-operations.md): "Never point a command at
   an instance you do not operate.")
2. **No temporary-mail accounts.** The Cloudflare account (and any Google
   or Resend account) is created by the user, with an email address they
   actually own and will keep. Never create accounts for the user, never
   use a disposable/tempmail address, and never register anything under
   an identity that is not the user's. An instance whose Cloudflare
   account is tied to a throwaway inbox is an instance the user will
   lose.
3. **Secrets never travel through chat, and never land in files.** Do not
   ask the user to paste a secret into the conversation. Do not write a
   secret value into any file in the checkout — not `wrangler.toml`, not
   `public/osler.config.json`, not an env file, not a note. The only
   places a secret value may exist are: the user's own password manager,
   a secure-input prompt of the agent platform, the hidden prompt of
   `wrangler secret put` typed by the user, or a pipe from a generator
   straight into `wrangler secret put` that never prints the value
   (Step 9). If a secret value ever appears in your terminal output,
   treat it as exposed: tell the user and rotate it.
4. **User-only actions stay user-only:** creating accounts, verifying
   email, enabling two-factor authentication, entering passwords and
   2FA codes, adding a payment method, buying a domain, and typing
   secret values the user owns (OAuth client secret, API keys, Gmail App
   Password). The agent may open the right page and say exactly what to
   click; the human's hands do those parts.
5. **Stop at every decision gate.** This runbook marks the points where
   the user chooses (names, domain or no domain, which optional
   integrations). Present the choice with its consequence in plain
   language, wait for the answer, then continue. Do not silently pick
   the paid option, ever.
6. **Report evidence, not vibes.** After each phase, tell the user what
   was created (names, URLs, database ids — ids are not secrets) and
   paste the verification output. "Done" without the health-check output
   is not done.

## What you are building

| Piece | Cloudflare service | Binding / name (as shipped) | Required? |
| --- | --- | --- | --- |
| Frontend (installable PWA, static export) | Pages | project name chosen in Step 3 | Yes (or worker-only, Step 12) |
| Backend API (accounts, sync, admin, exams) | Workers | Worker `osler-cloud` | Yes |
| Core database (users, sessions, sync, audit) | D1 | binding `DB`, database `osler-cloud` | Yes |
| Exams database (exams, attempts, stats) | D1 | binding `EXAMS_DB`, database `osler-exams` | Yes for exam mode; create it anyway (Step 6) |
| Content storage (web-admin content) | R2 | binding `CONTENT`, bucket `osler-content` | The binding ships active — create the bucket, or remove the block (Step 7) |
| Realtime sync hub, rate limiter, voice relay | Durable Objects | `USER_SYNC_HUB`, `RATE_LIMIT_WINDOW`, `VOICE_RELAY` | Automatic on deploy (migrations `v1`–`v3` in `wrangler.toml`) |
| Cleanup + stats rollup | Cron triggers | `0 * * * *`, `5 * * * *`, `17 3 * * *` | Automatic on deploy |
| Email relay (optional) | Workers | `osler-email` (`cloudflare/email-worker/`) | Optional (Step 15) |
| AI provider worker (optional) | Workers, private service binding | `osler-ai` (`cloudflare/ai-worker/`), binding `AI_SERVICE` | Optional (Step 16) |
| Config cache / email queue / telemetry sink | KV / Queues / Analytics Engine | `CONFIG_CACHE` / `EMAIL_QUEUE` / `TELEMETRY_AE` | Optional, shipped commented out (Step 16) |
| Sync shards + telemetry DB | D1 ×7 | `DB_SYNC_1`…`DB_SYNC_6`, `DB_TELEMETRY` | Later, only when sync data grows (Step 18) |

Everything above runs on the free tier for a small-to-medium instance —
see [Cost and free-tier limits](#cost-and-free-tier-limits) before
promising the user anything about money.

## Known traps (read before you start)

These are the places where a fresh setup actually breaks. Each one is
handled at the step named; this list exists so the agent recognises the
symptom instead of debugging blind.

1. **`workers_dev = false` ships in `cloudflare/worker/wrangler.toml`.**
   A fresh deploy therefore has **no `*.workers.dev` URL** — the Worker
   answers only on a custom domain/route. Older text (including parts
   of [SELF-HOSTING.md](../SELF-HOSTING.md) and
   [hosting.md](hosting.md)) still describes the backend URL as
   `https://osler-cloud.<account>.workers.dev`; with the shipped config
   that hostname does not exist. Decide in Step 3 how the Worker gets a
   public hostname, before you deploy anything. The comment in
   `wrangler.toml` explains why it is off: a `workers.dev` hostname is a
   second public surface that bypasses domain-scoped WAF/rate-limit/
   Access rules.
2. **The exams database must exist and be migrated before the Worker
   that binds it serves traffic.** The `EXAMS_DB` binding ships active
   in `wrangler.toml`, and there is deliberately no core-DB fallback:
   without the database, deploy/bind fails or every `/v1/exams*` route
   answers `503 exams_not_configured`. Create `osler-exams`, paste its
   id, and apply `migrations-exams/` **before** the first real deploy
   (Steps 6 and 8). Same for the core database: a fresh instance has no
   tables at all, so the first login fails until migrations run.
3. **The `CONTENT` R2 binding also ships active.** Deploying with the
   binding present but the bucket missing fails the deploy. Create
   `osler-content` first (Step 7), or comment the block out if the user
   will only ship static content packs — content routes then answer
   `503 Content storage not configured`.
4. **`GEMINI_ENCRYPTION_KEY` gates everything.** Outside loopback local
   development the Worker returns HTTP 503 to *every* request — health
   and login included — until this secret is set and decodes to at least
   32 bytes. And `npm run deploy` (the gated deploy) refuses to run
   until the secret exists, which is why the first deploy is a plain
   bootstrap `npx wrangler deploy` (Step 10) and only later deploys use
   the gated command. A 503 right after bootstrap is expected, not a
   bug.
5. **`scripts/cloudflare-init.js` does not match the shipped config.**
   It is an idempotent one-command initializer
   (`npm run osler -- deploy init --live -- --origin <url>`), but as of
   this writing it (a) finds the Worker URL by regex-matching a
   `*.workers.dev` URL in the deploy output — which trap 1 means will
   not appear, so it exits with "Could not find the Worker URL";
   (b) sets secrets before the first deploy exists; (c) only sets
   `GEMINI_ENCRYPTION_KEY` if it is handed an `--env-file` — and rule 3
   forbids putting secrets in a file; and (d) deploys with plain
   `wrangler deploy`, bypassing the secret gate. **Use the manual steps
   in this runbook.** They are the same operations, in an order that
   works with the shipped `wrangler.toml`. (Verified by reading the
   script; not run end-to-end — see the untested list.)
6. **Two migration chains exist; never mix them.** The shipped
   `wrangler.toml` points `DB` at the default `migrations/` directory
   (45 files at this writing) plus `migrations-exams/` for `EXAMS_DB`.
   `cloudflare/worker/migrations-fresh/` is a different, cohort-native
   baseline for a new empty instance; its own README says it "is never
   applied to a database that ran that chain". This runbook follows the
   shipped config (`migrations/` + `migrations-exams/`), which is what
   [SELF-HOSTING.md](../SELF-HOSTING.md) §4 documents. Do not switch
   `migrations_dir` to `migrations-fresh` unless the user explicitly
   asks for the cohort-native baseline and understands it is a
   different schema — that path is untested by this runbook.
7. **`ALLOWED_ORIGIN` must be the exact frontend origin** (scheme +
   host + port), and must be `https` for any public host — the Worker
   refuses to serve a non-local, non-https `ALLOWED_ORIGIN`. A mismatch
   means every browser request fails CORS while `curl` looks fine.
   `WORKER_URL` must be the Worker's real public origin, or Google
   OAuth callbacks and email links point at the wrong host.
8. **`public/osler.config.json` is branding and toggles, never
   secrets.** The build projects it onto a public schema and deletes
   the raw file from `out/`, but everything the student app renders is
   public by nature. Real secrets go through `wrangler secret put`
   only.

## Phase 0 — Decisions to collect from the user

Ask these before creating anything. Record the answers; every later step
uses them.

1. **Instance name / Pages project name** — becomes
   `https://<name>.pages.dev`. Lowercase letters, numbers, hyphens.
2. **Worker hostname strategy** (trap 1) — one of:
   - **Custom domain (recommended for anything public):** the user owns
     a domain whose DNS is on Cloudflare; the Worker gets e.g.
     `api.<domain>` and the frontend gets `<domain>` or
     `app.<domain>`. This is the only option that keeps
     `workers_dev = false` as shipped.
   - **`workers.dev` (no domain yet):** set `workers_dev = true` in the
     user's fork. Free and immediate, but it is the second public
     surface the shipped config deliberately avoids; recommend moving
     to a custom domain before real students depend on it, and say so
     in the final report.
   - **Worker-only hosting:** one Worker serves app + API on one
     hostname (`cloud.apiUrl: "same-origin"`), no Pages project. See
     Step 12 and [worker-only-hosting.md](worker-only-hosting.md) —
     note its own warning that a real deploy of this mode is not yet
     verified; the Pages + Worker split is the well-trodden path.
3. **Identity:** site name, organisation, support email, default
   language, which engines are enabled (`quiz | bank | written |
   flashcard | osce | library | video | exam`).
4. **Optional integrations, now or later:** Google Sign-In, Turnstile,
   transactional email (which provider), AI worker. Default: none now;
   each is a secret + a config flip later (Steps 14–16). Recommend
   Turnstile before opening registration to the public, and email
   before students need password resets.
5. **Who is the first admin** (username they will register with).

**Expect:** a short written summary of the choices.
**Verify:** read it back to the user and get an explicit "go".

## Phase 1 — Accounts (user only) and local prerequisites

### Step 1 — Create and secure the Cloudflare account — **User only**

**Do (agent):** open <https://dash.cloudflare.com/> in the browser and
hand over. Tell the user, in plain language:

1. Click **Sign up**, register with an email address they own and will
   keep (rule 2 — no tempmail), and choose a strong password they store
   in their password manager.
2. Open the verification email Cloudflare sends and click the link, so
   the account is activated.
3. Turn on two-factor authentication for the account (profile/security
   settings) and store the recovery codes in their password manager.
4. If the dashboard asks them to choose a plan, stay on **Free**. If a
   later step (R2, a domain, email sending) asks for a payment method,
   that is their decision at that moment — the agent never enters card
   details and never agrees to a paid plan on their behalf.

**Expect:** the user lands in the Cloudflare dashboard, logged in, on
the Free plan, with a verified email.
**Verify:** the dashboard shows their account; ask the user to confirm
2FA is on. Do not ask for the password or any code — ever.
**Untested:** exact dashboard labels and order of the sign-up/2FA
screens change often and were not re-verified against the live
dashboard for this runbook; follow what the page actually shows and
report any divergence.

### Step 2 — Local prerequisites and the code

**Do:**

```bash
node --version        # must be >= 22 (.nvmrc pins 22)
git --version
```

If Node is missing or old, the user installs Node 22 from
<https://nodejs.org/> (or their version manager) — an agent with
computer use may open the page; the install itself follows the user's
normal software-install consent.

Fork the repo on GitHub (user's GitHub account; the agent may drive the
browser, the user approves), then:

```bash
git clone https://github.com/<their-username>/osler.git
cd osler
git remote add upstream https://github.com/eyad-elghareeb/osler.git
npm run osler -- setup check --json
npm run osler -- setup check --install --worker   # npm ci, root + Worker
```

`setup check` verifies Node/npm/Git, that `public/osler.config.json`
parses, whether dependencies are installed, and that migration files
are present ([agent-operations.md](agent-operations.md)).

**Expect:** `"ok": true` in the JSON.
**Verify:** re-run `npm run osler -- setup check --json` after install;
a missing required tool exits 1 and prints the fix.

### Step 3 — Authenticate wrangler — **User approves in browser**

**Do:**

```bash
npx wrangler login
```

This opens the browser; **the user** reviews the authorization screen
and clicks Allow (entering password/2FA themselves if asked). Then:

```bash
npx wrangler whoami
```

**Expect:** `whoami` prints the user's account name/id and email.
**Verify:** the account id shown is the account created in Step 1 —
read it back to the user. If `whoami` shows an account the user does
not recognise, stop: every following command would create resources in
the wrong place (rule 1). Record the account id; it is needed again
for the optional analytics token (Step 16) and is not a secret.

Alternative auth (CI-style API token) exists — see
[deploy-setup.md](deploy-setup.md) for the least-privilege token used
by the guarded GitHub workflow — but for a first interactive setup,
`wrangler login` is the path. Never ask the user to paste an API token
into chat; if a token is ever needed, it goes through secure input
straight into the environment of the command that uses it.

## Phase 2 — Configure the instance identity

### Step 4 — `public/osler.config.json`

**Do:** edit `public/osler.config.json` (schema:
`src/lib/osler/config.ts`; full reference:
[environment.md](environment.md)):

- `site.{name,shortName,tagline,githubRepo,organisation,supportEmail}`
  from Phase 0; `site.url` = the final frontend https origin.
- `engines.<id>.enabled` per Phase 0. Note: disabling the `exam`
  engine hides exams in the UI; it does not remove the `EXAMS_DB`
  binding, so Step 6 still applies.
- `defaults.language` etc. as chosen.
- Leave `cloud.enabled` / `cloud.apiUrl` for Step 11, once the Worker
  hostname is real. (For worker-only hosting it becomes
  `"apiUrl": "same-origin"` — Step 12.)

**Expect:** the file still parses.
**Verify:** `npm run osler -- setup check --json` → `"ok": true`.
Commit the change in the user's fork; it contains no secrets (rule 3,
trap 8).

## Phase 3 — Provision Cloudflare resources

All commands in this phase run from `cloudflare/worker/` unless stated,
so wrangler reads the right `wrangler.toml`.

### Step 5 — Decide the Worker name and hostname, edit `wrangler.toml`

**Do:** open `cloudflare/worker/wrangler.toml`. It ships as:

- `name = "osler-cloud"` — keep it, unless this account will host more
  than one instance; then rename per instance so deploys cannot
  overwrite each other.
- `workers_dev = false` — per the Phase 0 decision:
  - custom domain: leave it `false`; the domain is attached in Step 10;
  - `workers.dev`: set it to `true` in the user's fork and note the
    trade-off in the final report.
- `[vars]`: set the real origins now (trap 7). For a Pages frontend at
  `https://<name>.pages.dev` and a Worker at `https://api.<domain>`
  (or the `workers.dev` URL once known):

```toml
[vars]
ALLOWED_ORIGIN = "https://<name>.pages.dev"   # exact frontend origin
APP_ORIGIN = "https://<name>.pages.dev"       # email-link base; uncomment the shipped line
WORKER_URL = "https://api.<domain>"           # exact Worker origin
TURNSTILE_ENABLED = "false"                   # until Step 14
```

If the `workers.dev` subdomain is not known yet (it appears after the
first deploy), put the expected value now and correct it after Step 10,
then redeploy — OAuth callbacks derive from `WORKER_URL`, so it must be
right before Google Sign-In is configured.

**Expect:** no `localhost` values left in `[vars]` for a public
instance.
**Verify:** re-read the file; `ALLOWED_ORIGIN`/`APP_ORIGIN` match the
frontend origin character-for-character, `WORKER_URL` matches the
Worker origin.

### Step 6 — Create both D1 databases and wire their ids

**Do:**

```bash
cd cloudflare/worker
npx wrangler d1 list          # what already exists in this account?
npx wrangler d1 create osler-cloud
npx wrangler d1 create osler-exams
```

If `d1 list` already shows `osler-cloud` or `osler-exams` and the user
did not just create them, **stop and ask** (rule 1) — do not adopt an
existing database. On a truly fresh account the list is empty.

Each `create` prints a `database_id`. Paste each id into the matching
block in `wrangler.toml` (the shipped file has no `database_id` lines;
add them):

```toml
[[d1_databases]]
binding = "DB"
database_name = "osler-cloud"
database_id = "<uuid from create osler-cloud>"

[[d1_databases]]
binding = "EXAMS_DB"
database_name = "osler-exams"
database_id = "<uuid from create osler-exams>"
migrations_dir = "migrations-exams"
```

Database ids are identifiers, not secrets; committing them in the
user's fork is fine and expected.

**Expect:** both creates succeed and print ids.
**Verify:** `npx wrangler d1 list` shows exactly `osler-cloud` and
`osler-exams` (plus anything the user already owned and told you
about), and the ids in `wrangler.toml` match the list.

### Step 7 — Create the R2 content bucket

**Do:**

```bash
npx wrangler r2 bucket create osler-content
```

The `[[r2_buckets]]` block (`binding = "CONTENT"`,
`bucket_name = "osler-content"`) already ships active, so the bucket
must exist before the first deploy (trap 3). If the user chose
static-packs-only and does not want web-admin content management,
comment that block out instead and skip this step — say clearly that
content-admin routes will answer 503 until it is enabled.

**User only, possibly:** Cloudflare may require the user to enable R2
on the account first, and may ask for a payment method even though the
free tier covers this instance's expected use. If the command or the
dashboard asks for that, stop and hand over: the user enables R2 /
adds payment details themselves, or decides to skip R2. The agent
never enters card details. **Untested:** whether a brand-new free
account is asked for a payment method to enable R2 was not verified
against a live account for this runbook.

**Expect:** bucket created (or the binding deliberately commented out).
**Verify:** the bucket is visible in the dashboard under R2, or
re-running the create command reports it already exists.

### Step 8 — Apply migrations: core first, then exams — before any deploy serves traffic

**Do:**

```bash
npm run db:migrate          # core: wrangler d1 migrations apply osler-cloud --remote
npm run db:migrate:exams    # exams: wrangler d1 migrations apply osler-exams --remote
```

Order and timing are the trap (trap 2): both databases are migrated
**before** the Worker is deployed for real, so the first request the
Worker ever serves already finds its tables — exams included. Wrangler
decides what is pending from the migration directories
(`migrations/` for core, `migrations-exams/` via `migrations_dir` for
exams); on a fresh database it applies the whole chain in filename
order. Do not hand-run individual SQL files, and do not point
`migrations_dir` at `migrations-fresh/` (trap 6).

Equivalent guarded form, if the user prefers the operations CLI
(dry-run by default; remote apply needs `--confirm` repeating the
database name):

```bash
npm run osler -- migrate apply --remote --live --confirm osler-cloud
npm run osler -- migrate apply --exams --remote --live --confirm osler-exams
```

(run from the repo root; see [agent-operations.md](agent-operations.md)).

**Expect:** each command lists the migrations it applied and exits 0.
**Verify:**

```bash
npx wrangler d1 migrations list osler-cloud --remote
npx wrangler d1 migrations list osler-exams --remote
```

Every migration shows as applied, none pending. Report the counts to
the user.

## Phase 4 — Secrets and the first deploy

### Step 9 — Generate the two required secrets (never printed, never filed)

Two secrets are required before the instance answers anything:

| Secret | What it is | Format |
| --- | --- | --- |
| `JWT_SECRET` | HMAC-SHA-256 signing key for session tokens | long random string, e.g. `openssl rand -base64 48` |
| `GEMINI_ENCRYPTION_KEY` | encrypts sensitive per-user fields (Gemini API keys) at rest in D1 | 32 random bytes, base64url; Worker 503s without it (trap 4) |

**Decision gate — who holds the values?** Explain to the user:
rotating `JWT_SECRET` signs everyone out (recoverable — they sign in
again); losing `GEMINI_ENCRYPTION_KEY` makes already-stored encrypted
fields unreadable (on a fresh instance, before users save keys, that
costs nothing; later it matters). Offer:

- **(a) User-generated (recommended for the long term):** the user
  generates both values in their password manager and types/pastes
  them at the hidden `wrangler secret put` prompt in Step 10, or via
  the agent platform's secure input. The agent never sees them.
- **(b) Agent-generated, piped:** the agent generates and pipes each
  value straight into `wrangler secret put` without printing it
  (commands in Step 10). Nobody ever knows the values; that is fine
  until a restore/migration needs them, at which point new values are
  set and the consequences above apply.

Either way: **never** in chat, **never** in a file (rule 3). In
particular do not use `cloudflare-init.js --env-file` for secrets, and
do not create `.dev.vars` with production values (that file is for
local `wrangler dev` only; `cloudflare/worker/.dev.vars.example` is
the template).

Optional secret `AUDIT_HMAC_KEY` (tamper-evident audit chain) can be
set the same way now or later; see [environment.md](environment.md).

### Step 10 — Bootstrap deploy, set secrets, gated deploy, attach hostname

Secrets are set on a Worker that exists, so the first deploy is a
bootstrap ([SELF-HOSTING.md](../SELF-HOSTING.md) §4 steps 4–6):

**Do:**

```bash
cd cloudflare/worker
npx wrangler deploy        # bootstrap only: creates the Worker
```

**Expect:** deploy succeeds; the Worker exists in the dashboard. Every
request to it returns 503 until `GEMINI_ENCRYPTION_KEY` is set — that
is trap 4 working as designed. With `workers_dev = false` and no
custom domain yet, there is no public URL to test; that is also
expected at this point.

Then set the required secrets. User-generated values (option a) — the
user types at the hidden prompt:

```bash
npx wrangler secret put JWT_SECRET
npx wrangler secret put GEMINI_ENCRYPTION_KEY
```

Agent-generated values (option b) — piped, never printed:

```bash
openssl rand -base64 48 | npx wrangler secret put JWT_SECRET
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))" \
  | npx wrangler secret put GEMINI_ENCRYPTION_KEY
```

(`wrangler secret put` reading the value from stdin is how
`scripts/cloudflare-init.js` sets secrets; the pipe form keeps the
value out of terminal output, shell history, and files.)

Then the real, gated deploy — it verifies `GEMINI_ENCRYPTION_KEY`
exists before publishing, and stamps the build version:

```bash
npm run deploy
```

From now on, **always** deploy the Worker with `npm run deploy` (or
`npm run deploy:worker` from the root), never plain `wrangler deploy`,
so the secret gate is never bypassed. Note: if a static export exists
in `out/` at the repo root, this deploy also uploads it with the
Worker (worker-only hosting, Step 12) and prints which mode it took —
read that line and make sure it is the mode the user chose. For the
Pages split, deploy the Worker before building the frontend, or
delete/rename a stale `out/` so the mode line says "API only".

Attach the public hostname, per the Phase 0 decision:

- **Custom domain:** the domain's DNS must be on this Cloudflare
  account (adding a domain/zone and changing nameservers at the
  registrar is **user only**; buying the domain is **user only**).
  Then attach the hostname to the Worker, either in the dashboard
  (Workers & Pages → `osler-cloud` → Settings → Domains & Routes →
  Add → Custom domain → `api.<domain>`) or by declaring a route in
  `wrangler.toml` and redeploying. **Untested:** the exact dashboard
  labels and the `routes = [{ pattern = "api.<domain>", custom_domain
  = true }]` config form are Cloudflare platform behaviour not
  exercised from this repo; follow what the dashboard shows, check
  `npx wrangler deploy --help` / current Cloudflare docs at runtime,
  and report what actually worked.
- **`workers.dev`:** with `workers_dev = true` set in Step 5, the
  deploy output prints `https://osler-cloud.<account-subdomain>.workers.dev`.
  If that differs from the `WORKER_URL` guessed in Step 5, correct
  `WORKER_URL` and run `npm run deploy` again.

**Expect:** gated deploy prints the secret-gate PASS line and the
assets-mode line, and exits 0.
**Verify:**

```bash
curl https://<worker-origin>/v1/health
# → {"ok":true,"googleEnabled":false,"turnstileEnabled":false,"emailCodeEnabled":false}
npx wrangler secret list    # names only: JWT_SECRET, GEMINI_ENCRYPTION_KEY
```

`googleEnabled`/`turnstileEnabled`/`emailCodeEnabled` are `false`
until Steps 14–15 configure them; `ok:true` is the pass condition now.
If health still 503s, the `GEMINI_ENCRYPTION_KEY` secret is missing,
malformed, or under 32 bytes decoded — re-set it and redeploy.

## Phase 5 — Frontend

### Step 11 — Point the frontend at the Worker, build, deploy to Pages

**Do:** in `public/osler.config.json`:

```jsonc
"cloud": {
  "enabled": true,
  "apiUrl": "https://<worker-origin>",
  "syncQbank": true,
  "syncFlashcards": true
}
```

`cloud.apiUrl` is the recommended setting (it wins over the
`NEXT_PUBLIC_CLOUD_API_URL` env var). Also confirm `site.url` is the
frontend origin. Then, from the repo root:

```bash
npm run generate-manifests     # only needed after adding/removing content packs
npm run build                  # static export → out/
npm run osler -- deploy check --json
CF_PAGES_PROJECT=<name> npm run deploy:pages
```

`deploy check` asserts the built artifact (a build with sign-in/sync
silently off, or one still carrying the raw config, never reaches the
network); `deploy:pages` runs the same artifact check again and then
`wrangler pages deploy out --project-name <name>`. The Pages project
is created by the first deploy if it does not exist
(`scripts/cloudflare-init.js` creates it explicitly with
`wrangler pages project create <name> --production-branch main`;
running that first is harmless and makes the production branch
explicit). The `functions/[[path]].js` Pages Function (RSC dot-path
rewrite) ships with the deploy automatically.

**Expect:** build succeeds, `deploy check` is green, Pages deploy
prints the deployment URL.
**Verify:** open `https://<name>.pages.dev` in the browser — the app
loads with the instance's name/branding, and Settings → Sync shows the
cloud backend as available. If the app loads but sync/auth fails with
CORS errors in the console, `ALLOWED_ORIGIN` does not match this
origin exactly (trap 7): fix `wrangler.toml`, `npm run deploy` the
Worker, reload.

### Step 12 — Alternative: worker-only hosting (one hostname, no Pages)

Only if the user chose it in Phase 0. Set
`"cloud": { "enabled": true, "apiUrl": "same-origin" }`, set
`ALLOWED_ORIGIN`/`APP_ORIGIN`/`WORKER_URL` all to the single hostname,
then:

```bash
npm run build
npm run deploy:worker    # uploads out/ with the Worker; prints the assets line
```

**Expect:** the deploy prints `Assets: … this deploy serves the app
and the API (worker-only hosting).`
**Verify:** the hostname serves the app, and
`curl https://<hostname>/v1/health` returns `ok:true` on the same
origin. **Untested:** [worker-only-hosting.md](worker-only-hosting.md)
states a real `wrangler deploy` with a real export has not been
verified yet — routing is verified against local `wrangler dev` only.
Tell the user this plainly; if the first real deploy misbehaves, fall
back to the Pages split (Step 11), which needs no code change.

### Step 13 — Custom domain for the frontend (Pages) and DNS

Skip if the user is staying on `*.pages.dev` for now.

**Do (agent drives, user approves):**

1. The domain must be a zone on this Cloudflare account. Adding the
   domain and pointing the registrar's nameservers at Cloudflare is
   **user only** (registrar login, and buying the domain if needed).
   Wait for the zone to show Active before continuing — DNS
   propagation is not instant and not in the agent's control.
2. Cloudflare Dashboard → Pages → the project → Custom domains → Set
   up a custom domain → enter the hostname (e.g. `app.<domain>` or
   the apex). Cloudflare provisions TLS automatically
   ([hosting.md](hosting.md) §8). If the hostname is in the same
   account's zone, the DNS record is created for you; if the dashboard
   instead shows a CNAME target to add elsewhere, the user adds it at
   their DNS provider.
3. Update every place the old origin was written, then redeploy both
   sides: `ALLOWED_ORIGIN` + `APP_ORIGIN` in `wrangler.toml`
   (`npm run deploy` in `cloudflare/worker/`), and `site.url` in
   `public/osler.config.json` (rebuild + `deploy:pages`). If Google
   Sign-In is configured, its authorized JavaScript origin changes too
   (Step 14).

**Expect:** the custom hostname serves the app over https with a valid
certificate.
**Verify:** load the app on the custom domain, sign in (Step 17
account), confirm Settings → Sync is connected — that proves
`ALLOWED_ORIGIN` followed the domain. Keep the `pages.dev` hostname
working or disable it deliberately; do not leave two origins half
configured (`ALLOWED_ORIGIN` admits one primary origin; additional
hostnames go in `worker.origins` in the instance config — see
[cohort-tenancy.md](cohort-tenancy.md) — only if the user truly needs
both).

### Post-deploy check — mandatory after every manual deploy

A deploy command exiting 0 is not proof the instance works. A manual
TEST deploy once shipped three silent breakages at once: the page
downloaded instead of rendering (`Content-Type:
application/octet-stream`), the app booted in local mode (cloud
disabled in the baked config, so sign-in and sync were off), and the
admin saw zero content. `scripts/check-post-deploy.mjs` asserts what a
visitor and the admin actually get, and it is the last step of every
manual deploy — first setup, updates, and redeploys alike:

**Do:**

```bash
# TEST instance (the default target):
npm run check:post-deploy
# Any other instance (Pages split: frontend and Worker origins differ):
node scripts/check-post-deploy.mjs --url https://<frontend-origin> \
  --api-url https://<worker-origin>
```

**Expect:** every line `ok` and exit 0. The check verifies, with
read-only GETs and retries while the deploy propagates:

1. `GET /` renders — 200 with `Content-Type: text/html` (never
   `application/octet-stream`), no attachment disposition, HTML body.
2. The backend is connected — `GET /v1/health` and `GET /v1/config`
   return 200, and health says `ok:true`.
3. Cloud is enabled in the config baked into the shipped bundle (not
   local mode), and its `apiUrl` is `same-origin` or points at the API
   origin being checked.
4. The published content is not zero — courses, curriculum nodes and
   content links from `/v1/config` (what the app and the admin panel
   show). With an admin token in `OSLER_ADMIN_TOKEN` (environment
   only, never argv), `GET /v1/admin/stats` must also return 200 with
   `contentCount > 0`.

**Verify / failure rule:** a red check means **the deploy failed**,
even if `wrangler` exited 0. Fix the cause, redeploy, and re-run until
green **before** telling the user the deploy is done — never report a
deploy as successful on a red check, and never drop a red line from
the report. Paste the check output into the report as the evidence.

The manual deploy scripts run this automatically after a successful
deploy when `OSLER_POST_DEPLOY_URL` is set (plus
`OSLER_POST_DEPLOY_API_URL` for the Pages split), or when the built
config's `site.url` is the TEST origin
(`https://osler-trial.osler-trial-eyad.workers.dev`) — so a manual
TEST deploy cannot skip it by forgetting an env var. A red check fails
the deploy command itself. For a manual TEST deploy, either form works:

```bash
OSLER_POST_DEPLOY_URL=https://osler-trial.osler-trial-eyad.workers.dev \
  npm run deploy:worker        # check runs automatically, gates exit code
npm run check:post-deploy      # or run it explicitly right after
```

Any other manual deploy where the check did not run automatically:
run it by hand as the final step. The one exception is a brand-new
instance before first content (Step 18) — there the content check is
expected red until content exists; say so in the report instead of
claiming a green deploy.

## Phase 6 — Optional integrations (each: secret + config flip + redeploy)

Do these only if the user chose them. Every secret value the user owns
is typed by the user at the hidden prompt or via secure input
(rule 3/4); every shared token the agent invents is generated and
piped, never printed. After any `wrangler.toml` change, redeploy the
Worker with `npm run deploy`; after any `osler.config.json` change,
rebuild and redeploy Pages.

### Step 14 — Turnstile and Google Sign-In

**Turnstile (recommended before public registration).** Login
brute-force protection otherwise relies only on rate limits + the D1
lockout; Turnstile adds a free human-verification gate on
register/login/reset.

**Do:**

1. **User approves in browser:** create a Turnstile widget at
   <https://dash.cloudflare.com/?to=/:account/turnstile>
   ([security.md](security.md)), naming it for the instance and
   listing the frontend hostname(s). The dashboard shows a **site
   key** (public) and a **secret key**.
2. Put the site key in `public/osler.config.json` →
   `cloud.turnstileSiteKey` (public by design), rebuild, redeploy
   Pages.
3. The **user** sets the secret key at the hidden prompt:
   `npx wrangler secret put TURNSTILE_SECRET_KEY` (in
   `cloudflare/worker/`).
4. Set `TURNSTILE_ENABLED = "true"` in `wrangler.toml` `[vars]`
   (quoted string — wrangler vars are strings) and `npm run deploy`.

Order matters: enabling the flag before the site key is live locks
everyone out of login. **Expect:** `GET /v1/health` reports
`"turnstileEnabled":true`. **Verify:** register/login shows the
Turnstile widget and succeeds; a login attempt without solving it is
refused. **Untested:** exact widget-creation screens; follow the
dashboard.

**Google Sign-In.** Full reference:
[cloudflare-backend.md](cloudflare-backend.md) §Google Sign-In
Configuration.

**Do:**

1. **User only:** in [Google Cloud Console](https://console.cloud.google.com)
   (their own Google account — rule 2), Google Auth Platform →
   Credentials → Create credentials → OAuth client ID, type **Web
   application**:
   - Authorized JavaScript origin: the frontend origin, e.g.
     `https://<name>.pages.dev`;
   - Authorized redirect URI:
     `https://<worker-origin>/v1/auth/google/callback` — must match
     `<WORKER_URL>/v1/auth/google/callback` byte-for-byte.
   Google shows a client ID and client secret. Configuring the OAuth
   consent screen (app name, support email, scopes) is part of this
   and is the user's to approve.
2. The **user** sets both at hidden prompts (bare values only — a
   client ID pasted with an `https://` prefix is sent to Google
   verbatim and rejected):

   ```bash
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   ```

3. Confirm `WORKER_URL` in `wrangler.toml` is the real Worker origin;
   `npm run deploy` if it changed.

**Expect:** `GET /v1/health` reports `"googleEnabled":true`.
**Verify:** "Continue with Google" on the login screen completes the
round trip and lands signed in. Note the linking rule: a Google
identity only links onto an existing password account whose email is
verified; on an instance without email, an admin can mark an address
verified manually (Admin → Users → the user → "Email verified" → Mark
verified) — only for addresses the user controls.

### Step 15 — Transactional email (password reset / verification)

Without a provider the app works, but reset/verification endpoints
report email disabled and no mail is sent. The Worker picks the first
fully configured provider in this precedence (from the comments in
`cloudflare/worker/wrangler.toml`): native Cloudflare Email Sending →
`EMAIL` service binding → `EMAIL_WORKER_URL` relay → Resend. Configure
**one**.

Also required for any provider: `APP_ORIGIN` set to the frontend
origin (Step 5), so links in mail point at the app.

**Option A — Gmail relay, no domain needed (simplest first setup).**
Full walkthrough: [`cloudflare/email-worker/README.md`](../cloudflare/email-worker/README.md).

1. **User only:** enable 2-Step Verification on their Google account,
   then create an App Password named `osler` at
   <https://myaccount.google.com/apppasswords>. Mail will be sent
   from their Gmail address.
2. Deploy the relay (agent runs; user types the two values they own
   at hidden prompts; the shared token is agent-generated and piped —
   the same value must land on both Workers, so generate it once into
   a shell variable in one session, pipe it to both `secret put`
   calls, never echo it, and `unset` it after):

   ```bash
   cd cloudflare/email-worker
   npm install
   npx wrangler secret put GMAIL_USER            # user types: their Gmail address
   npx wrangler secret put GMAIL_APP_PASSWORD    # user types: the 16-char App Password
   npx wrangler secret put EMAIL_TOKEN           # shared secret (piped)
   npx wrangler deploy
   ```

3. Wire the main Worker, preferred same-account service binding:
   uncomment in `cloudflare/worker/wrangler.toml`

   ```toml
   [[services]]
   binding = "EMAIL"
   service = "osler-email"
   ```

   set the matching token (`npx wrangler secret put
   EMAIL_WORKER_TOKEN`, same piped value), and `npm run deploy`.
   Cross-account alternative: `EMAIL_WORKER_URL` var +
   `EMAIL_WORKER_TOKEN` secret pointing at the relay's public URL —
   only if the relay lives on a different account.

**Expect:** relay health answers
`curl https://osler-email.<account>.workers.dev/health` →
`{"ok":true}` (503 `{"ok":false}` until the Gmail credentials and a 16+ character token are set; the address is never returned) (the relay ships without
`workers_dev = false`, so it has a public hostname; with the service
binding it does not need one for the main Worker to reach it).
**Verify:** Admin → Email shows the provider configured; "Send test
email" delivers; a real password-reset request arrives and its link
opens the app on `APP_ORIGIN`. `GET /v1/health` reports
`"emailCodeEnabled":true`.

**Option B — Resend (branded domain).** **User only:** create the
Resend account with their own email, verify their domain there
(DNS records at their provider), create an API key. Then user types
at hidden prompts:

```bash
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put EMAIL_FROM     # e.g. Osler <noreply@their-domain>
npm run deploy
```

**Verify:** as above (Admin → Email test + a real reset mail).

**Option C — Native Cloudflare Email Sending (paid, domain
onboarded).** From the `wrangler.toml` comments: onboard the domain
(`npx wrangler email sending enable <domain>`), uncomment the
`[[send_email]]` block (`name = "EMAIL_SEND"`), set `EMAIL_FROM` to an
address on that domain, redeploy. **Untested** from this repo and a
paid path — only on the user's explicit choice, with the cost stated
first.

### Step 16 — AI worker, KV cache, email queue, analytics, quota panel (all optional)

None of these block a working instance. Each ships commented out in
`wrangler.toml`; enabling one is uncomment + create + redeploy.

- **AI worker** (`cloudflare/ai-worker/`, Worker `osler-ai`): owns
  provider keys and the gateway call; reachable only via a private
  service binding, no public URL. Without it every `/v1/ai` route
  answers 503 and the app hides AI features.

  ```bash
  cd cloudflare/ai-worker
  npm install
  npx wrangler secret put AI_WORKER_TOKEN        # shared secret (piped, both Workers)
  node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))" \
    | npx wrangler secret put AI_KEY_ENCRYPTION_KEY
  npx wrangler deploy
  ```

  Then uncomment the `[[services]]` block (`binding = "AI_SERVICE"`,
  `service = "osler-ai"`) in the main `wrangler.toml`, set the same
  `AI_WORKER_TOKEN` there, redeploy. `AI_GATEWAY_TOKEN` is only for
  calls routed through a Cloudflare AI Gateway. Provider API keys
  themselves are entered later in the admin UI / by students, never
  in files or chat. **Verify:** AI features appear in the app instead
  of the "not configured" state. (The AI worker's `DB` binding points
  at the same `osler-cloud` database; if the core database was
  renamed, update `cloudflare/ai-worker/wrangler.toml` to match,
  including its `database_id`.)

- **KV config cache** (`CONFIG_CACHE`): caches the admin config
  document for 60s; absent, the Worker reads R2 as before. Create
  with `npx wrangler kv namespace create OSLER_CONFIG_CACHE`, paste
  the id into the commented `[[kv_namespaces]]` block, uncomment,
  redeploy. (Command from the `wrangler.toml` comment; **untested**
  here.)
- **Email queue** (`EMAIL_QUEUE`): fan-out for cohort-wide mail;
  absent, delivery is inline and free-safe. The commented block names
  queues `osler-email` + dead-letter `osler-email-dlq` and also needs
  `worker.async.emailQueue` true in the admin config. Creating the
  queues themselves is not scripted in this repo — check
  `npx wrangler queues --help` / the dashboard at runtime.
  **Untested.**
- **Analytics Engine sink** (`TELEMETRY_AE`, dataset
  `osler_telemetry`): additive telemetry copy, needs
  `worker.telemetry.analyticsEngine` true in the admin config; D1
  stays the source of truth. **Untested** here.
- **Live quota panel:** without it, Admin → Analytics shows
  D1-derived estimates. To go live: paste the account id (Step 3) as
  `CF_ACCOUNT_ID` in `[vars]`, have the **user** create an API token
  at <https://dash.cloudflare.com/profile/api-tokens> with exactly
  Account → Account Analytics → Read (optionally + Account → D1 →
  Read for measured storage), user types it at
  `npx wrangler secret put CF_ANALYTICS_TOKEN`, redeploy. Full guide:
  [cloudflare-analytics.md](cloudflare-analytics.md).

## Phase 7 — First admin, first content, smoke tests

### Step 17 — Create the first admin

Admin is **not** granted at registration.

**Do:**

1. The user registers through the app (`/login` → create account)
   with the Phase 0 username and a password they choose (policy: 8+
   characters, 2 character classes). The agent does not choose or
   type the user's password.
2. Promote that account:

   ```bash
   cd cloudflare/worker
   npx wrangler d1 execute osler-cloud --remote \
     --command "UPDATE users SET role = 'admin' WHERE username = '<their-username>' COLLATE NOCASE;"
   ```

**Expect:** the command reports one row changed.
**Verify:** the user reloads the app — the admin panel appears in the
navigation; Admin → Users lists their account with the admin role.
(Do not use `cloudflare/worker/seed-admin.ts` for this: it seeds the
**local** dev database and takes the password as a command-line
argument, which lands in shell history — wrong tool for a real
instance.)

### Step 18 — Import content

A fresh instance already shows the bundled demo packs under
`public/osler-content/` ([demo-content.md](demo-content.md)) — sample
data to replace or remove for a real instance, not a curriculum.
Three ways real content gets in; pick per the user's material:

1. **Static packs in the repo** (simplest): place packs under
   `public/osler-content/<category>/…` (`qbank/`, `flashcard/`,
   `osce/`, `library/`, `videos/`; branch folders group, leaf folders
   hold merged JSON), then
   `npm run generate-manifests && npm run build` and redeploy Pages.
   Authoring standards: [skills/osler-content-authoring.md](skills/osler-content-authoring.md).
   Never delete a content folder to rename it — uids change and
   student progress resets.
2. **Web-admin content (R2):** with the `CONTENT` bucket live
   (Step 7), admins create/edit packs in the admin panel
   (draft → pending → published). No deploy needed per pack.
3. **Bulk upload from the terminal:** the operations CLI uploads local
   packs to the Worker/R2; credentials come from the environment only,
   never argv, and the user supplies them via secure input:

   ```bash
   npm run osler -- content upload --url https://<worker-origin>   # dry-run plan
   OSLER_ADMIN_USER=… OSLER_ADMIN_PASS=… \
     npm run osler -- content upload --url https://<worker-origin> --live
   ```

   Read the dry-run plan before adding `--live`
   ([agent-operations.md](agent-operations.md),
   [content-pipeline.md](content-pipeline.md)). Never run bulk admin
   operations (`backfill`, `gc-orphans`, `regenerate-manifest`) in a
   loop or on a schedule ([bulk-ops-runbook.md](bulk-ops-runbook.md)).

**Expect:** the pack appears in the app.
**Verify:** global search in the app finds a question/article from the
pack, and opening it renders. That — not the upload exit code — is
the proof.

### Step 19 — Smoke tests (all of them, in order)

**Do / Verify:**

- [ ] Post-deploy check green (see
  [Post-deploy check](#post-deploy-check--mandatory-after-every-manual-deploy)
  in Phase 5): `node scripts/check-post-deploy.mjs --url
  https://<frontend-origin> --api-url https://<worker-origin>` exits 0
  — page renders as `text/html`, health/config 200, cloud enabled in
  the shipped bundle, published content not zero. A red check means
  the deploy failed; fix and re-run before reporting anything.
- [ ] `curl https://<worker-origin>/v1/health` →
  `{"ok":true,…}` with `googleEnabled` / `turnstileEnabled` /
  `emailCodeEnabled` matching what was actually configured.
- [ ] `npm run osler -- health --url https://<worker-origin> --json`
  exits 0; with an admin token in `OSLER_ADMIN_TOKEN` (secure input,
  environment only), `osler health --admin` also probes D1 and the
  content bucket ([instance-health.md](instance-health.md)).
- [ ] Frontend loads on its final origin; no CORS errors in the
  console; Settings → Sync shows the backend connected.
- [ ] Register a throwaway student account, sign out, sign back in.
  (Delete it afterwards from Admin → Users if the user wants a clean
  instance.)
- [ ] Answer a quiz question signed in; open the same account in a
  second browser/device — progress syncs (the realtime hub pokes the
  other device within seconds).
- [ ] Admin panel: Analytics renders; Users lists the admin + the
  test student; Email page shows the configured provider (or
  "disabled" if none was chosen).
- [ ] Exams: if the `exam` engine is enabled, the exams surface loads
  without `exams_not_configured` — that error means `EXAMS_DB` is
  unbound or unmigrated (trap 2); fix binding/migrations, redeploy.
- [ ] If Turnstile: widget on register/login/reset, login succeeds.
  If Google: full sign-in round trip. If email: test mail + a real
  password-reset mail whose link lands on `APP_ORIGIN`.
- [ ] PWA: install prompt / manifest loads
  (`https://<frontend-origin>/manifest.webmanifest` is valid JSON).
- [ ] `GET https://<frontend-origin>/osler.config.json` is a 404 (the
  raw admin config is stripped from the export by design).

**Expect:** every box checked with output the user can see.
**Verify:** paste the health JSON and the `osler health` result into
the final report. Any red item is reported as red, with the fix
attempted — not silently dropped from the list.

## Phase 8 — Hand over, and what comes later

### Step 20 — Final report to the user

Report, in plain language:

- URLs: frontend, Worker, health endpoint; Pages project, Worker
  name, D1 database names + ids, R2 bucket, account id.
- What is enabled vs deliberately off (Google, Turnstile, email
  provider, AI worker, KV/queue/analytics), and the one-line way to
  enable each later.
- Which secrets exist (names only) and who holds the values
  (Step 9 option a/b); the rotation consequences.
- Choices with a future cost: `workers.dev` instead of a custom
  domain, R2 skipped, email skipped (no password reset), demo content
  still present.
- The smoke-test evidence from Step 19.
- Commit and push the fork's config changes (`wrangler.toml` ids/vars,
  `osler.config.json`) so the instance is reproducible from the repo —
  after checking `git diff` contains no secret values.

### Later, when needed (not first-setup work)

- **Updates:** pull upstream, then **migrations before redeploy**:
  `npm run db:migrate` + `npm run db:migrate:exams`, then
  `npm run deploy`, rebuild + redeploy Pages. Every manual redeploy
  ends with the post-deploy check (Phase 5): green before anyone is
  told the update landed, red means the deploy failed and gets fixed
  first. The desktop Instance
  Manager's guided wizard automates parts of setup/upgrades in plain
  language, but its publishing step is not wired yet
  ([desktop-app.md](desktop-app.md)) — do not promise it as the
  deploy path today.
- **D1 sharding** when sync storage grows: `npm run db:shard` creates
  six sync shards + telemetry (8 of the 10 free-tier database slots),
  migrates rows, activates bindings; deploy, verify, then
  `npm run db:shard -- --prune`. Low-traffic window; details in
  [`cloudflare/worker/README.md`](../cloudflare/worker/README.md).
- **Content backup bucket:** `npx wrangler r2 bucket create
  osler-content-backup` + a `CONTENT_BACKUP` binding, then the
  backup/restore procedure in
  [instance-backup-and-restore.md](instance-backup-and-restore.md) —
  including rehearsing a restore before it is needed.
- **Guarded production deploys via GitHub:** once the instance is
  real, move deploys to the workflow in
  [deploy-setup.md](deploy-setup.md) (least-privilege token in the
  `production` environment) instead of an agent's terminal.

## Cost and free-tier limits

From [hosting-costs.md](hosting-costs.md) — read it before quoting
numbers; the summary:

- A free deployment comfortably serves roughly **200–300 daily active
  users** (~1000 monthly, exam-season spikes ~600) at **$0/month**:
  Workers 100k requests/day, D1 5M rows read/day and 100k rows
  written/day (account-wide), 500 MB storage per database, R2
  10 GB-month, Pages unlimited requests.
- Sharding multiplies **storage only** (~2.5 GB usable sync pool);
  row quotas stay account-wide.
- What actually makes a free instance expensive is behaviour, not
  students: bulk admin operations in loops, polling admin analytics,
  bulk folder renames. The agent rules in
  [agent-operations.md](agent-operations.md) and
  [bulk-ops-runbook.md](bulk-ops-runbook.md) exist for this.
- Move to Workers Paid when a documented limit is genuinely hit
  (bulk-import subrequest budget, D1 row caps from real usage, >2.5 GB
  sync storage, >10 databases) — a user decision, with the price
  stated first, never an agent default. Optional paid pieces named in
  this runbook: native Cloudflare Email Sending, a custom domain's
  registration, Resend beyond its free allowance.

**Untested:** Cloudflare's current free-tier numbers and prices are
platform facts that change; the figures above are the repo's own
sizing notes, not a live quote. Check the account's plan page with
the user before promising $0 for their expected load.

## Troubleshooting quick map

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Worker deploy succeeds but no URL / hostname does not resolve | `workers_dev = false`, no custom domain attached (trap 1) | Step 10 hostname options |
| Every Worker request 503, health included | `GEMINI_ENCRYPTION_KEY` missing/malformed/<32 bytes (trap 4) | Re-set secret, `npm run deploy` |
| `npm run deploy` refuses: secret missing | Gated deploy before secrets exist | Bootstrap order, Step 10 |
| Deploy fails on D1/R2 binding | Database/bucket not created, or `database_id` not pasted (traps 2–3) | Steps 6–7, then redeploy |
| `/v1/exams*` → `503 exams_not_configured` | `EXAMS_DB` unbound or `migrations-exams/` not applied | Step 6 + Step 8, redeploy |
| App loads, auth/sync dead, CORS errors in console | `ALLOWED_ORIGIN` ≠ frontend origin exactly (trap 7) | Fix `[vars]`, redeploy Worker |
| Google sign-in redirect mismatch | Redirect URI ≠ `<WORKER_URL>/v1/auth/google/callback` | Step 14; fix console entry or `WORKER_URL` |
| Login impossible after enabling Turnstile | Flag on before site key live | Step 14 order; temporarily `TURNSTILE_ENABLED = "false"` |
| Reset mail never arrives | No provider, or `APP_ORIGIN` unset/wrong | Step 15; Admin → Email test |
| Content routes 503 | `CONTENT` bucket missing/binding removed | Step 7 |
| `cloudflare-init.js` exits "Could not find the Worker URL" | It expects a `workers.dev` URL (trap 5) | Use this runbook's manual steps |

The long list is [troubleshooting.md](troubleshooting.md).

## What is verified, and what is not

**Verified from this repo's code and docs while writing this page**
(commands, binding names, order constraints, and error strings were
read from the source, not remembered):

- `cloudflare/worker/wrangler.toml`: Worker name `osler-cloud`,
  `workers_dev = false`, active `DB` / `EXAMS_DB` / `CONTENT`
  bindings, commented KV/queue/analytics/shard/service blocks,
  Durable Objects + `v1`–`v3` migrations, both cron triggers,
  `[vars]` names, email/AI provider precedence comments.
- `cloudflare/worker/package.json` scripts: `db:migrate`,
  `db:migrate:exams`, `db:migrate:shards`, `db:shard`, gated
  `deploy`; root `package.json`: `build`, `deploy:pages`,
  `deploy:worker`, `generate-manifests`, `osler` CLI.
- Migration directories: `migrations/` (core), `migrations-exams/`
  (5 files), `migrations-sync/`, `migrations-telemetry/`, and the
  separate `migrations-fresh/` baseline with its never-mix rule.
- `scripts/cloudflare-init.js` behaviour and its mismatches (trap 5);
  `scripts/deploy-pages.mjs` artifact check + `CF_PAGES_PROJECT`;
  `cloudflare/worker/scripts/deploy.mjs` assets-mode line;
  `scripts/verify-gemini-encryption-secret.mjs` gate.
- Worker source: `/v1/health` response fields, 503 without
  `GEMINI_ENCRYPTION_KEY`, `exams_not_configured`, env/binding
  inventory in `src/env.ts`.
- `scripts/osler.mjs` help output for `setup`, `deploy`, `migrate`,
  `content` (dry-run defaults, `--confirm`, env-only secrets).
- Email/AI worker `wrangler.toml` + READMEs (secret names, service
  bindings, health endpoints); Google/Turnstile steps from
  [cloudflare-backend.md](cloudflare-backend.md) and
  [security.md](security.md); free-tier sizing from
  [hosting-costs.md](hosting-costs.md) and the worker README.

**Untested — platform behaviour not exercised end-to-end for this
page.** Treat these as "follow what the screen/CLI actually says and
report divergences", not as guarantees:

- The full sequence against a brand-new live Cloudflare account
  (account sign-up/activation/2FA screens, first-Workers-visit
  subdomain registration, whether R2 enablement asks for a payment
  method, Pages project auto-creation on first deploy).
- Custom-domain attachment for the Worker (dashboard labels and the
  `routes = [{ …, custom_domain = true }]` config form) and DNS
  propagation timing.
- Turnstile widget creation screens; Google Cloud Console consent
  screen flow; Resend domain verification.
- Worker-only hosting real deploy (its own doc says unverified);
  native Email Sending onboarding command; KV namespace creation
  command; queue creation (not scripted in this repo); Analytics
  Engine dataset provisioning.
- Current Cloudflare free-tier limits/prices as a live quote.

If a step diverges from reality, the agent's job is to stop, show the
user what the screen actually says, adapt with their approval, and
note the divergence in the final report — never to force the runbook
onto the account.

## Field notes — disposable trial instance (2026-12-24)

These notes come from a real attempt to stand up a throwaway Osler
instance on a brand-new Cloudflare account, separate from any live
instance with student data, to prove deploy and load behaviour A to Z.
They record what actually happened, including where it stopped, so the
next agent (and the next user) does not rediscover it.

### The three Cloudflare auth surfaces are not interchangeable

The single biggest time sink was assuming one sign-in covers the rest.
It does not. There are three separate surfaces, and each must be
established on its own:

1. **Dashboard browser login.** The user signs in at
   `dash.cloudflare.com` in the agent's browser. Saving that login in a
   credential vault lets the browser sign in again later, but it grants
   no API access and no CLI access.
2. **Connector / MCP OAuth.** If the agent platform offers a Cloudflare
   connector, it has its own OAuth consent flow and its own connection
   state. A saved dashboard login does **not** connect it: in this run
   the connector still reported `not_connected` after the dashboard
   login was saved, and the connect link had to be sent to the user
   separately. Check connector status explicitly; never infer it from
   the browser.
3. **Wrangler auth.** `wrangler deploy`, `wrangler d1`, and
   `wrangler r2` need either `wrangler login` (browser OAuth approval
   by the user) or `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`
   in the environment. Neither the dashboard session nor the connector
   supplies these. Decide which route the user prefers in Phase 0 and
   collect it before provisioning anything.

Practical order that avoids dead ends: send the user the connector
connect link **and** ask which wrangler route they want, in the same
message, before touching resources. Verify each surface with a
harmless read (connector `status`/`whoami`, `wrangler whoami`) and
record which are green.

### Expect an email one-time code on first dashboard sign-in

First sign-in to a new account from a new browser triggered an email
one-time code even with the correct saved password. Plan for it: tell
the user a code may arrive, ask them for it when the page asks, and
enter it promptly (codes expire). Do not retry the password repeatedly
while waiting; that risks lockout and does not skip the code step.

### Disposable trial hygiene

- Name everything for the trial (Worker, D1 databases, R2 bucket,
  Pages project) with an obvious throwaway suffix, and write the names
  down before creating anything, so teardown is a checklist, not an
  archaeology project.
- Never point a trial at a live instance's databases, bucket, or
  hostname, and never reuse live secrets. Generate fresh trial secrets.
- Seed only synthetic/demo content. No real student data, ever, even
  "just to test with realistic volume" — generate volume instead.
- Record the exact `dev` commit deployed, so results map to code.

### Stress test plan for the trial instance

Run load only against the trial hostname, in this order, recording
p50/p95 latency, error rate, and status-code mix for each stage:

1. **Smoke first.** Health endpoint, home page, one authenticated
   read, one write (attempt/review ingest) — all green before load.
2. **Read ramp.** Concurrent GETs on the hottest read paths (content
   lists, question bank reads) at increasing concurrency
   (for example 10 → 50 → 100), short bursts, watching for 429s from
   the Worker's own rate limits versus platform errors — they mean
   opposite things.
3. **Write ramp.** Authenticated ingest writes at the same steps.
   Confirm the per-user buckets and daily D1 write caps behave as
   documented instead of erroring unpredictably.
4. **Mixed soak.** A few minutes of mixed read/write at the highest
   clean level from the ramps. Watch D1 rows read/written and R2
   operations in the dashboard against free-tier quotas.
5. **Stop conditions.** Stop the ramp on sustained 5xx, on quota
   warnings, or if latency degrades non-linearly; record the level
   where it happened. A trial that burns the account's daily quota
   teaches nothing and blocks the rest of the day's testing.

Report template: commit, hostname, stage, concurrency, duration,
requests, p50/p95, error %, 429 count, quota consumed, verdict. If a
stage was not run, say so plainly — never present a plan as results.

### Status of this run (honest)

As of 2026-12-24 the trial stopped at authentication: dashboard login
saved, email code requested, connector still `not_connected`, wrangler
not yet authenticated. No resources were created, nothing was deployed,
and no load numbers exist yet. The next agent should start from the
auth checklist above, then follow Phases 2–7 of this runbook, then the
stress plan, and append the measured results here.

## See also

[SELF-HOSTING.md](../SELF-HOSTING.md) (canonical human guide) ·
[agent-setup.md](agent-setup.md) (short agent checklist) ·
[agent-operations.md](agent-operations.md) (every operational job +
CLI) · [hosting.md](hosting.md) · [hosting-costs.md](hosting-costs.md) ·
[environment.md](environment.md) · [cloudflare-backend.md](cloudflare-backend.md) ·
[worker-only-hosting.md](worker-only-hosting.md) ·
[deploy-setup.md](deploy-setup.md) · [docs index](README.md)
