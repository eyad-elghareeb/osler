# Fork push-deploy: fork Osler, connect Cloudflare, deploy by pushing

[العربية](fork-deploy.ar.md) · English

Fork Osler, connect **your own** Cloudflare account once, and from then on
**every push to your fork's `main` branch deploys your instance**: the app and
its API as one Cloudflare Worker, with its D1 databases and R2 bucket created
for you on the first run and database migrations applied before the Worker on
every run. No Pages project, no manual deploy commands, and an agent with push
access to your fork can apply a patch and deploy it by pushing — the Cloudflare
token never leaves GitHub.

> This is the fork path. Upstream (`eyad-elghareeb/osler`) never deploys this
> way: its deploys stay manual ([`deploy-setup.md`](deploy-setup.md)), and the
> workflow in this guide skips itself there. For the full manual A→Z, see
> [`../SELF-HOSTING.md`](../SELF-HOSTING.md); for white-labelling and staying in
> sync, see [`forking.md`](forking.md).

## What one push does

`.github/workflows/deploy-cloudflare.yml` runs a single job on a push to
`main` (or a manual dispatch). In order it:

1. **Decides** with `scripts/fork-deploy-guard.mjs`: upstream repository or
   `ALLOW_PRODUCTION_DEPLOY` not `true` → the run **skips** (green, nothing
   deployed); `osler-mu61` in `SITE_URL` or the worker name → **hard refusal**.
2. **Builds** the static app (`npm ci`, manifests, `npm run build` with
   `NEXT_PUBLIC_SITE_URL` set to your `SITE_URL`).
3. **Ensures resources exist**: D1 `osler-cloud`, D1 `osler-exams`, R2
   `osler-content` — created only if absent, **never deleted**. Existing
   resources with those names are reused as they are, so use a Cloudflare
   account dedicated to this instance.
4. **Records Time Travel bookmarks** for both databases in the run summary —
   the undo point for this deploy.
5. **Applies migrations** `DB` then `EXAMS_DB`, before the Worker.
6. **Deploys one Worker** serving the app and the API from your `SITE_URL`
   origin, stamped with the pushed commit (`BUILD_COMMIT`).
7. **Verifies** the live site: page renders, `/v1/health` + `/v1/config`
   answer, cloud is enabled in the shipped bundle, and health reports the
   pushed commit as the serving commit. Empty published content is allowed
   here (a fresh fork has none yet); everything else must pass.

A second push while a deploy runs queues behind it; deploys are never
cancelled halfway.

## The settings, all of them

There is exactly **one GitHub secret**. Everything else is a variable, and the
two Worker runtime secrets live on Cloudflare, set once from your computer.

| Setting | Kind | Where | Value |
| --- | --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | secret | GitHub environment `production` | the Cloudflare token from step 3 |
| `CF_ACCOUNT_ID` | variable | GitHub environment `production` | your Cloudflare account ID |
| `ALLOW_PRODUCTION_DEPLOY` | variable | GitHub repository | `true` (anything else = push-deploys off) |
| `SITE_URL` | variable | GitHub repository | your instance address, e.g. `https://osler-cloud.<your-subdomain>.workers.dev` |
| `OSLER_WORKER_NAME` | variable | GitHub repository | optional; default `osler-cloud` |
| `JWT_SECRET` | Worker secret | Cloudflare, via `wrangler secret put` | long random string (step 5) |
| `GEMINI_ENCRYPTION_KEY` | Worker secret | Cloudflare, via `wrangler secret put` | 32 random bytes, base64url (step 5) |

## Step 1 — Fork, and turn Actions on

1. Open <https://github.com/eyad-elghareeb/osler> and click **Fork**
   (top-right). Choose your account or organisation. Leave
   **Copy the `main` branch only** unchecked if you want the `dev` branch in
   your fork too.
2. In **your fork**, open the **Actions** tab and click
   **I understand my workflows, enable them**. Forks start with workflows
   disabled; without this click nothing in this guide runs.

Your fork's `main` is where deploys come from. Note that upstream development
lands on `dev`; step 6 brings the current code (including this workflow) into
your `main`. After that, keeping your fork current is the agent flow below.

## Step 2 — Pick your address (`SITE_URL` and worker name)

Decide now; changing the address later means changing `SITE_URL`, the config,
and telling your students.

- **Free `workers.dev` address (simplest):** your site is
  `https://<worker-name>.<account-subdomain>.workers.dev`. The worker name
  defaults to `osler-cloud` (set `OSLER_WORKER_NAME` in step 4 for another).
  Your account subdomain is shown in the Cloudflare dashboard under
  **Workers & Pages** (the `*.workers.dev` subdomain for the account; you can
  view/change it there). So `SITE_URL` is typically
  `https://osler-cloud.<your-subdomain>.workers.dev`.
- **Custom domain:** add the domain as a zone in the same Cloudflare account
  first (**Websites → Add a site**), then `SITE_URL` is e.g.
  `https://study.example.edu`. The deploy attaches it to the Worker as a
  custom domain (DNS record and certificate are created for you), and the
  token in step 3 needs two extra zone permissions.

Also enable R2 once: Cloudflare dashboard → **R2** → follow the enable flow
(the free tier covers a starting instance; Cloudflare may ask for a payment
method to enable R2 even on the free plan). The workflow creates the
`osler-content` bucket, but it cannot enable R2 on the account for you.

## Step 3 — Create the Cloudflare API token (least privilege)

1. Cloudflare dashboard → your profile icon → **My Profile** → **API Tokens**
   → **Create Token** → **Create Custom Token** (at the bottom).
2. Name it e.g. `osler-fork-deploy`.
3. Add exactly these permissions:
   - **Account → Workers Scripts → Edit**
   - **Account → D1 → Edit**
   - **Account → Workers R2 Storage → Edit**
   - Custom domain only, additionally: **Zone → Workers Routes → Edit**,
     **Zone → DNS → Edit**, **Zone → Zone → Read**
4. **Account Resources**: include your account. Custom domain only:
   **Zone Resources**: include only that zone.
5. **Continue to summary → Create Token**, and copy the token. You will paste
   it into GitHub in step 4 and nowhere else. Nothing else is needed: no
   Pages, no KV, no account-wide zone access for a `workers.dev` site.

## Step 4 — Put the settings in GitHub

In **your fork**:

1. **Settings → Environments → New environment**, name it exactly
   `production`, **Configure environment**.
2. Under **Deployment branches and tags**, choose **Selected branches and
   tags → Add deployment branch or tag rule → Branch → `main`**. Now only
   `main` can read the token. (Do not add required reviewers unless you want
   every push to wait for a click — that defeats push-deploy.)
3. On the same environment page: **Environment secrets → Add secret** —
   name `CLOUDFLARE_API_TOKEN`, paste the token from step 3.
4. **Environment variables → Add variable** — name `CF_ACCOUNT_ID`, value your
   account ID (Cloudflare dashboard → **Workers & Pages** overview shows the
   Account ID; it is also in the dashboard URL).
5. **Settings → Secrets and variables → Actions → Variables tab → New
   repository variable**, three times:
   - `ALLOW_PRODUCTION_DEPLOY` = `true`
   - `SITE_URL` = your address from step 2 (https, no path, no trailing
     slash needed)
   - `OSLER_WORKER_NAME` = only if you chose a worker name other than
     `osler-cloud`

Setting `ALLOW_PRODUCTION_DEPLOY` to anything but `true` later is the
one-click way to stop push-deploys; pushes then skip quietly.

## Step 5 — Set the two Worker runtime secrets (once, from your computer)

The Worker refuses to serve without these, and the deploy gate refuses to
deploy without `GEMINI_ENCRYPTION_KEY`, so set them before the first deploy.
They are never GitHub secrets and never go in the repo.

```bash
git clone https://github.com/<your-username>/osler.git
cd osler/cloudflare/worker
npm ci
npx wrangler login
# If you chose a custom worker name, add --name <your-worker-name> to both:
npx wrangler secret put JWT_SECRET
npx wrangler secret put GEMINI_ENCRYPTION_KEY
```

Each command prompts for the value (paste it; it is not echoed). Generate the
values first, in another terminal:

```bash
openssl rand -base64 48                                            # JWT_SECRET
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"  # GEMINI_ENCRYPTION_KEY
```

On the first `secret put`, wrangler offers to create the Worker — answer yes;
the first push-deploy replaces the placeholder with the real thing. If your
wrangler refuses because the Worker does not exist yet, create it once with
`npx wrangler deploy` (add `--name <your-worker-name>` if you renamed it),
then run the two `secret put` commands. Keep the generated values somewhere
safe: rotating `JWT_SECRET` signs everyone out, and losing
`GEMINI_ENCRYPTION_KEY` makes saved Gemini keys unreadable.

## Step 6 — Point the app at its own origin, bring in current code, push

Worker-only hosting serves the app and API from one origin, so the instance
config must enable cloud as **same-origin**. In your clone:

```bash
cd ../..   # repo root
git remote add upstream https://github.com/eyad-elghareeb/osler.git
git fetch upstream
git checkout main
git merge upstream/dev
```

Then edit `public/osler.config.json` — at minimum:

```json
{
  "site": { "name": "My Medical School", "url": "https://osler-cloud.<your-subdomain>.workers.dev" },
  "cloud": { "enabled": true, "apiUrl": "same-origin" }
}
```

(Keep the rest of the file; this shows only the fields that must change.
`site.url` must equal your `SITE_URL`.) Commit and push:

```bash
git add public/osler.config.json
git commit -m "Configure this fork for push-deploy"
git push origin main
```

That push is the first deploy. Watch it in your fork's **Actions** tab →
**Deploy to Cloudflare (fork)**. The run summary records the resources, the
two D1 bookmarks, the site and the commit. When it is green, open `SITE_URL`:
register your account, then promote yourself to admin (from
`cloudflare/worker/`):

```bash
npx wrangler d1 execute osler-cloud --remote \
  --command "UPDATE users SET role = 'admin' WHERE username = '<your-username>' COLLATE NOCASE;"
```

Reload the app — the admin panel appears. Publish content from the admin;
until you do, the instance legitimately has zero published content, which is
why the workflow's post-deploy check allows empty content.

## Updating: the agent patch flow

An agent (or you) updates the instance with git alone — no Cloudflare access
needed, because the token stays in the GitHub environment:

```bash
git clone https://github.com/<your-username>/osler.git
cd osler
git remote add upstream https://github.com/eyad-elghareeb/osler.git
git fetch upstream
git checkout main
git merge upstream/dev        # or: git cherry-pick <patch> / git am <patch-file>
# Resolve conflicts keeping YOUR public/osler.config.json (cloud same-origin,
# your site name/url). Never commit a secret.
npm ci && npm run generate-manifests && npm run build   # optional local proof
git push origin main          # <- this deploys
```

Then confirm the **Actions** run for that commit is green and that
`curl https://<your-site>/v1/health` reports `buildCommit` equal to the pushed
SHA. That equality is the proof the new code is serving; a green build alone
is not. To rehearse without deploying, dispatch the workflow manually from
`main` with **dry_run** checked (Actions → Deploy to Cloudflare (fork) → Run
workflow): it builds only and reads no credential. Dispatching with dry_run
unchecked deploys `main` again as-is — the way to retry after fixing a
setting.

## Rollback

- **Code:** `git revert <bad-commit>` on `main`, push. The revert deploys
  like any other push, and git history stays honest. Emergency alternative:
  `npx wrangler rollback` (from `cloudflare/worker/`, after `wrangler login`)
  returns the Worker to its previous version immediately — but the next push
  overwrites it, so still revert in git afterwards.
- **Database:** migrations are forward-only; the undo is the Time Travel
  bookmark recorded in the deploy run's summary. Restoring loses every write
  after that bookmark, per database, so treat it as surgery: stop writes
  first (tell students, or take the site down), then either dispatch the
  **Migrate** workflow from `main` with action `restore`, the database name
  and the bookmark, or run
  `npx wrangler d1 time-travel restore osler-cloud --bookmark=<bookmark>`.
  Restore `osler-exams` from its own bookmark if the bad deploy migrated it.
- **Stop deploying:** set `ALLOW_PRODUCTION_DEPLOY` to `false`. The live site
  keeps serving the last deploy; pushes skip.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Run is skipped / no run at all | Actions not enabled in the fork (step 1), push was not to `main`, or `ALLOW_PRODUCTION_DEPLOY` is not exactly `true`. Skips are green on purpose. |
| Run waits for approval | The `production` environment has required reviewers, or its branch rule does not include `main` (step 4). |
| `CLOUDFLARE_API_TOKEN is not set` / `CF_ACCOUNT_ID is not set` | They belong on the `production` **environment**, not as repository secrets/variables (step 4). |
| Cloudflare API 403 / permission error | The token is missing one of the step-3 permissions, or its account/zone resources do not include this account/zone. Custom domains need the three zone rows. |
| R2 bucket creation fails | R2 is not enabled on the account yet (step 2). Enable it in the dashboard, then re-run (dispatch with dry_run unchecked). |
| Deploy refuses: `GEMINI_ENCRYPTION_KEY is missing` | Step 5 was skipped, or the secrets were set on a different worker name than `OSLER_WORKER_NAME`. Set them, then re-run. |
| Config check fails: cloud not same-origin | `public/osler.config.json` on `main` still has upstream defaults. Apply step 6 and push. |
| Site loads but sign-in/sync are off | Same cause as above, or `SITE_URL` does not match the address you opened (workers.dev subdomain or custom domain). They must be the same origin. |
| Post-deploy check: buildCommit mismatch | The previous deploy is still serving, or health is edge-cached (60s; the workflow retries past it). If it persists, the deploy step above it failed — read that log. |
| Existing `osler-cloud` data appears | Resources with the fixed names already existed in that Cloudflare account and were reused. Use a dedicated account for a fresh instance; the workflow never deletes anything. |

## Safety properties, stated plainly

- Only people/agents who can push to your fork's `main` can deploy. Pull
  requests never trigger this workflow and cannot read the environment secret.
- The token can edit Workers scripts, D1 and R2 in one account (plus one
  zone's routes/DNS for a custom domain) — that is the whole blast radius,
  and it lives only in the `production` environment restricted to `main`.
- The workflow creates resources if absent and never deletes or renames
  anything. Bookmarks precede every migration.
- `osler-mu61` anywhere in `SITE_URL` or the worker name is refused outright.
- What is **not** proven by this repository's tests: a real first deploy
  against a real fork and Cloudflare account. The guard, the generated
  config, the workflow syntax and the post-deploy check are tested; the first
  green run on your fork is the end-to-end proof. If it fails, the run log
  names the step, and re-running after the fix is safe — every step is
  idempotent.
