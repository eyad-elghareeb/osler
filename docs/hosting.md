# Hosting Osler

Osler ships as a **static export** (Next.js `output: "export"`) plus an optional **Cloudflare Worker** backend. This guide walks you through **every** hosting option, from one-click Cloudflare deploy to fully self-hosted on a VPS, including Docker, reverse-proxy TLS, environment configuration, custom domains, and post-deploy verification.

> **Source repository:** <https://github.com/eyad-elghareeb/osler>
> **License:** MIT — see [LICENSE](../LICENSE).
> **Related guides:** [`forking.md`](./forking.md) · [`deployment.md`](./deployment.md) · [`security.md`](./security.md) · [`environment.md`](./environment.md)

---

## Table of Contents

1. [Hosting decision matrix](#1-hosting-decision-matrix)
2. [Prerequisites](#2-prerequisites)
3. [Option A: Cloudflare Pages + Worker (recommended)](#3-option-a-cloudflare-pages--worker-recommended)
4. [Option B: Vercel (frontend) + Cloudflare Worker (backend)](#4-option-b-vercel-frontend--cloudflare-worker-backend)
5. [Option C: Self-hosted VPS with Caddy](#5-option-c-self-hosted-vps-with-caddy)
6. [Option D: Docker container](#6-option-d-docker-container)
7. [Option E: Static export to GitHub Pages / Netlify (no cloud backend)](#7-option-e-static-export-to-github-pages--netlify-no-cloud-backend)
8. [Configuring custom domains](#8-configuring-custom-domains)
9. [Environment variables](#9-environment-variables)
10. [Post-deploy verification checklist](#10-post-deploy-verification-checklist)
11. [Operating & monitoring](#11-operating--monitoring)
12. [Upgrading your instance](#12-upgrading-your-instance)

---

## 1. Hosting decision matrix

| Need | Recommended host | Why |
| --- | --- | --- |
| Easiest, free-tier friendly, full-stack | **Cloudflare Pages + Worker** | Same vendor for frontend + backend + D1 + R2. Free tier covers ~100k requests/day. |
| Frontend on Vercel, backend on Cloudflare | **Vercel + Cloudflare Worker** | Vercel has best-in-class Next.js DX. Worker still free for backend. |
| Full control, on-prem, or no vendor lock-in | **Self-hosted VPS with Caddy** | Run on Hetzner / DigitalOcean / your own metal. Caddy handles TLS automatically. |
| Container orchestration | **Docker container** | One image, runs anywhere (k8s, ECS, Nomad). |
| Just the static frontend (no accounts) | **GitHub Pages / Netlify** | No backend, no D1, no R2 — just static export. |

### Free tier limits to be aware of

| Vendor | Limit | Notes |
| --- | --- | --- |
| Cloudflare Workers | 100,000 requests/day | Cron triggers: 5 maximum. |
| Cloudflare D1 | 500 MB storage/database, 5M rows read/day | Easily covers a school of ~500 students. |
| Cloudflare R2 | 10 GB storage, 1M Class A ops/month | Plenty for content objects. |
| Vercel (Hobby) | 100 GB bandwidth, 100 GB-Hours compute | Adequate for small instances. |
| Resend (free) | 100 emails/day, 3000/month | Enough for password resets. |

---

## 2. Prerequisites

For all options:

- **Node.js 22** (see `.nvmrc`)
- **Git** to clone the repo
- A fork of the repo on GitHub (see [`forking.md`](./forking.md))

For options that use the Cloudflare Worker backend:

- A **Cloudflare account** (free tier works)
- A **D1 database** created in your Cloudflare account
- An **R2 bucket** if you want admin content management (optional but recommended)

For self-hosted / Docker:

- A Linux server (Ubuntu 22.04+ recommended) with at least 1 GB RAM
- A domain name with DNS A/AAAA records pointing to your server
- Ports 80 and 443 open inbound

---

## 3. Option A: Cloudflare Pages (static) + Worker (backend) (recommended)

This is the simplest full-stack option and stays within Cloudflare's free tier for most small-to-medium deployments.

**Architecture:** Osler is built as a Next.js static export (`output: "export"` → `out/`). The static site is deployed to Cloudflare Pages (.pages.dev). The optional Worker (in `cloudflare/worker/`) hosts the auth, sync, admin, and content APIs. The Pages site talks to the Worker cross-origin via `cloud.apiUrl` (set in `public/osler.config.json`).

### Step 1: Deploy the Worker backend

```bash
cd cloudflare/worker
npm install

# Create D1 database
npx wrangler d1 create osler-cloud
# → Paste the returned database_id into wrangler.toml

# Set secrets
npx wrangler secret put JWT_SECRET
# → Paste a long random string (openssl rand -base64 48)

# Apply migrations
npm run db:migrate

# (Optional) Configure Google Sign-In
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET

# (Optional) Configure password reset email
npx wrangler secret put RESEND_API_KEY

# Deploy
npm run deploy
```

Update `wrangler.toml`:

```toml
[vars]
ALLOWED_ORIGIN = "https://your-app.pages.dev"   # or your custom domain
WORKER_URL      = "https://osler-cloud.<your-subdomain>.workers.dev"
TURNSTILE_ENABLED = "false"                     # set "true" after configuring Turnstile
APP_ORIGIN      = "https://your-app.pages.dev"  # for password-reset links
```

### Step 2: Deploy the frontend to Cloudflare Pages

Either via the dashboard (connect your GitHub fork → new project → framework preset: Next.js) or via Wrangler:

```bash
npm install
npm run build
# Output: out/  (Next.js static export)
npx wrangler pages deploy out --project-name osler
```

Set the Pages environment variable `NEXT_PUBLIC_CLOUD_API_URL` to your Worker URL, **or** edit `public/osler.config.json`:

```jsonc
"cloud": {
  "enabled": true,
  "apiUrl": "https://osler-cloud.<your-subdomain>.workers.dev",
  "syncQbank": true,
  "syncFlashcards": true
}
```

### Step 3: Create your first admin user

Because the admin role is not granted at registration time, you need to promote a user manually after first signup:

```bash
# Sign up via the UI at least once, then:
npx wrangler d1 execute osler-cloud --remote --command \
  "UPDATE users SET role = 'admin' WHERE username = '<your-username>';"
```

After this, sign in at `https://your-app.pages.dev/admin` with your account.

### Step 4: (Recommended) Put the admin panel behind Cloudflare Access

The admin shell reads the `cf-access-authenticated-user-email` header (set by Cloudflare Zero Trust Access) and refuses to render in production if the header is missing. To enable:

1. Cloudflare Dashboard → Zero Trust → Access → Applications → Add Application → Self-hosted
2. Application domain: `your-app.pages.dev` (or path `/admin*`)
3. Identity provider: Email OTP / Google Workspace / Okta / etc.
4. Save. Visiting `/admin` will now require Cloudflare Access authentication before reaching the Next.js app.

---

## 4. Option B: Vercel (frontend) + Cloudflare Worker (backend)

Use this option if you want Vercel's superior Next.js DX (preview deployments, edge functions, analytics) but keep the Cloudflare Worker for the account backend.

### Frontend on Vercel

1. Push your fork to GitHub.
2. Vercel dashboard → New Project → import the repo.
3. Framework preset: **Next.js**. Build command: `npm run build`. Output: leave default.
4. Environment variables: `NEXT_PUBLIC_CLOUD_API_URL=https://osler-cloud.<your-subdomain>.workers.dev`.
5. Deploy.

### Backend on Cloudflare Worker

Follow the same steps as [Option A, Step 1](#step-1-deploy-the-worker-backend). Update `wrangler.toml` → `ALLOWED_ORIGIN` to your Vercel domain (e.g. `https://your-app.vercel.app`).

> **Note**: Vercel preview deployments have unique URLs (`your-app-git-feature-username.vercel.app`), and each one is a separate origin. The Worker admits only the origins in its allowed set — `ALLOWED_ORIGIN` plus any `worker.origins` in the instance config — so a preview deployment cannot reach the Worker until its own URL is listed there. The set matches exact origins, not patterns, so there is no wildcard for previews today: every preview URL is one more entry, and those URLs change as branches come and go. Add the specific URL of a preview you use regularly, and otherwise point previews at the production URL or give the preview its own Worker.

---

## 5. Option C: Self-hosted VPS with Caddy

For maximum control, run on your own VPS. Caddy handles TLS automatically via Let's Encrypt.

### Step 1: Provision the server

```bash
# On a fresh Ubuntu 22.04+ VPS:
sudo apt update && sudo apt install -y nodejs npm caddy

# Use Node 22 via nvm
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.7/install.sh | bash
nvm install 22 && nvm use 22 && nvm alias default 22
```

### Step 2: Clone and build

```bash
git clone https://github.com/<your-username>/osler.git /opt/osler
cd /opt/osler
npm ci
npm run build
# Output: out/  (Next.js static export)
```

### Step 3: Serve the static export

Osler is a static export, so there is no Next.js server runtime. This option uses `serve` as a small static file server on localhost; systemd keeps it running and Caddy handles public TLS and reverse proxying.

```bash
sudo apt install -y caddy
```

Create a systemd service at `/etc/systemd/system/osler.service` to serve `out/` on port 3000:

```ini
[Unit]
Description=Osler static export (serve out/)
After=network.target

[Service]
Type=simple
User=osler
WorkingDirectory=/opt/osler
ExecStart=/usr/bin/npx --prefix /opt/osler serve /opt/osler/out -l 3000
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo useradd -r -s /bin/false osler
sudo chown -R osler:osler /opt/osler
sudo systemctl daemon-reload
sudo systemctl enable --now osler
sudo systemctl status osler
```

### Step 4: Configure Caddy

`/etc/caddy/Caddyfile`:

```caddyfile
your-domain.com {
    encode gzip zstd
    reverse_proxy localhost:3000

    # Security headers
    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains; preload"
        X-Content-Type-Options nosniff
        X-Frame-Options DENY
        Referrer-Policy strict-origin-when-cross-origin
        Permissions-Policy "camera=(self), microphone=(self), geolocation=()"
        Cross-Origin-Opener-Policy same-origin
        Cross-Origin-Resource-Policy same-origin
    }
}
```

```bash
sudo systemctl reload caddy
```

Caddy will auto-provision a Let's Encrypt TLS certificate on first request.

### Step 5: Backend (Cloudflare Worker or offline)

For self-hosted deployments you have two supported choices:

1. **Cloudflare Worker** — same as Option A. Point `ALLOWED_ORIGIN` to your VPS domain.
2. **No backend** — set `cloud.enabled = false` in `osler.config.json`. The app runs entirely offline; no accounts, no sync.

The repository does not include a local SQLite backend. Accounts and cross-device sync require the Cloudflare Worker unless you build and maintain a separate backend.

### Step 6: Updating

```bash
cd /opt/osler
git pull
npm ci
npm run build
sudo systemctl restart osler
```

---

## 6. Option D: Docker container

Osler is a static export, so the production image just needs to serve `out/`. Create a `Dockerfile` in the repo root; the repository does not include one:

```dockerfile
# syntax=docker/dockerfile:1.7
FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
ARG NEXT_PUBLIC_CLOUD_API_URL
ENV NEXT_PUBLIC_CLOUD_API_URL=${NEXT_PUBLIC_CLOUD_API_URL}
RUN npm run generate-manifests
RUN npm run build

FROM nginx:1.27-alpine AS runner
COPY --from=builder /app/out /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
```

Save the following as `nginx.conf` beside the Dockerfile. It serves the static export's real route files and returns 404 for missing paths; query parameters do not require rewrite rules:

```nginx
server {
    listen 80;
    root /usr/share/nginx/html;
    index index.html;

    location / {
        try_files $uri $uri/ =404;
    }

    location /_next/static/ {
        expires 1y;
        add_header Cache-Control "public, immutable";
    }
}
```

The cloud API URL is baked into the static export at build time. Pass it as a Docker build argument (or set `cloud.apiUrl` in `public/osler.config.json` before building):

```bash
docker build --build-arg NEXT_PUBLIC_CLOUD_API_URL=https://osler-cloud.example.workers.dev -t osler:latest .
docker run -d \
  --name osler \
  -p 3000:80 \
  --restart unless-stopped \
  osler:latest
```

For Docker Compose with Caddy as TLS terminator:

Put `NEXT_PUBLIC_CLOUD_API_URL=https://osler-cloud.example.workers.dev` in a `.env` file beside `docker-compose.yml`. Compose passes it to the image build; setting it only when the container starts cannot change the already-built static files.

```yaml
# docker-compose.yml
services:
  osler:
    build:
      context: .
      args:
        NEXT_PUBLIC_CLOUD_API_URL: ${NEXT_PUBLIC_CLOUD_API_URL:-}
    restart: unless-stopped
    expose:
      - "80"

  caddy:
    image: caddy:2
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./docs/examples/Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    depends_on:
      - osler

volumes:
  caddy_data:
  caddy_config:
```

The sample [`Caddyfile`](examples/Caddyfile) is used by this Compose example. Change `your-domain.com` to the domain pointed at this host before starting the stack.

```bash
docker compose up -d
docker compose logs -f
```

---

## 7. Option E: Static export to GitHub Pages / Netlify (no cloud backend)

If you don't need accounts, sync, or admin content management, Osler can run as a pure static site.

1. Set `cloud.enabled = false` in `public/osler.config.json`.
2. Build with `npm run build`.
3. Deploy `out/` to GitHub Pages or Netlify (set the publish directory to `out`).

> **Note**: Osler's video engine, AI assistant, and P2P sync work fine without the Cloudflare backend. Only accounts, cross-device progress sync, and the admin panel are disabled.

> **Note**: the desktop app deploys to Cloudflare only. Static export to GitHub Pages or Netlify is a manual step: build, then upload `out/` yourself. For GitHub Pages, set `basePath` and `assetPrefix` to `/<repo>/` in the Next config before building, otherwise the assets 404 under the subpath.

---

## 8. Configuring custom domains

### Cloudflare Pages

1. Cloudflare Dashboard → Pages → your project → Custom domains → Set up a custom domain.
2. Cloudflare auto-provisions TLS via its Universal SSL.
3. Update `wrangler.toml` → `ALLOWED_ORIGIN` and `APP_ORIGIN` to your custom domain.
4. Redeploy the Worker: `npm run deploy`.

### Vercel

1. Vercel dashboard → your project → Settings → Domains → Add.
2. Follow the DNS instructions Vercel provides (typically an A record or CNAME).
3. Update Worker `ALLOWED_ORIGIN` and `APP_ORIGIN`.

### Self-hosted

Just point your DNS A/AAAA record at your server's IP. Caddy will auto-provision TLS via Let's Encrypt on first request.

---

## 9. Environment variables

See [`environment.md`](./environment.md) for the complete reference. The short version:

| Variable | Required | Used by |
| --- | --- | --- |
| `NEXT_PUBLIC_CLOUD_API_URL` | If cloud backend enabled | Frontend — Worker URL |
| `NEXT_PUBLIC_INVIDIOUS_HOST` | Optional | Frontend — alternative YouTube frontend |
| `JWT_SECRET` | Yes (Worker) | Backend — HMAC signing |
| `ALLOWED_ORIGIN` | Yes (Worker) | Backend — CORS |
| `WORKER_URL` | For Google Sign-In | Backend — OAuth callback |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | For Google Sign-In | Backend |
| `RESEND_API_KEY` / `EMAIL_FROM` / `APP_ORIGIN` | For password reset | Backend |
| `TURNSTILE_ENABLED` / `TURNSTILE_SECRET_KEY` | Optional | Backend — anti-bot |

---

## 10. Post-deploy verification checklist

After deploying, run through this checklist to confirm everything works:

- [ ] Visit `https://your-domain/` — page loads, no console errors
- [ ] Visit `https://your-domain/api/route` — returns expected response (or 404 in production)
- [ ] If cloud backend enabled:
  - [ ] `curl https://<worker-domain>/v1/health` returns `{ok:true, ...}`
  - [ ] Register a test account from the UI
  - [ ] Login / logout works
  - [ ] Settings → Sync shows "Synced" status after a few seconds
- [ ] If admin role configured:
  - [ ] Visit `/admin` — login prompt appears
  - [ ] Sign in — admin shell loads with sidebar nav
  - [ ] Dashboard shows real stats
  - [ ] Users tab lists registered users
  - [ ] Content tab shows empty state (or existing content)
  - [ ] Audit tab loads (may be empty if no admin actions yet)
- [ ] PWA install prompt works (Chrome address bar shows install icon)
- [ ] Lighthouse PWA audit passes
- [ ] `https://your-domain/manifest.webmanifest` returns valid JSON
- [ ] If Turnstile enabled: register/login shows the challenge widget

---

## 11. Operating & monitoring

### Logs

| Host | How to view logs |
| --- | --- |
| Cloudflare Worker | `cd cloudflare/worker && npm run tail` |
| Cloudflare Pages | Dashboard → Pages → your project → Functions → Logs |
| Vercel | Dashboard → your project → Logs |
| VPS / systemd static file server | `journalctl -u osler -f` |
| Docker | `docker compose logs -f osler` |

### Database inspection (Cloudflare D1)

```bash
cd cloudflare/worker
npx wrangler d1 execute osler-cloud --remote --command "SELECT COUNT(*) FROM users;"
npx wrangler d1 execute osler-cloud --remote --command "SELECT id, username, role, created_at FROM users ORDER BY created_at DESC LIMIT 10;"
npx wrangler d1 execute osler-cloud --remote --command "SELECT action, COUNT(*) FROM admin_audit GROUP BY action;"
```

### R2 inspection

```bash
npx wrangler r2 object list osler-content --remote
npx wrangler r2 object get osler-content/content/library/abc123/published.json /tmp/out.json
```

### Backups

- **D1**: the Instance Generator's table-by-table backup (`--no-schema` per table, leaving out `content_fts`, which the schema's triggers rebuild). A whole-database `wrangler d1 export` refuses this schema: it contains an FTS5 virtual table. See `docs/instance-backup-and-restore.md`.
- **R2**: Use `r2 object get` per object or a script that walks the prefix tree
- **VPS / Docker**: retain the previous static build and Docker image tags for frontend rollback. User study progress is stored in each browser; back up D1 and R2 for cloud data. A custom backend's database needs its own backup plan.

### Scheduling cron

The Worker's hourly cron is defined in `wrangler.toml`:

```toml
[triggers]
crons = ["0 * * * *"]
```

This runs the `scheduled` handler which prunes expired sessions, OAuth states, reset tokens, and audit-log entries older than 1 year. Verify cron is firing by checking Workers → your worker → Triggers → Cron triggers in the dashboard.

---

## 12. Upgrading your instance

To pull in upstream changes (see [`forking.md`](./forking.md) for the full forking workflow):

```bash
git fetch upstream
git merge upstream/main           # or rebase
# Resolve conflicts in osler.config.json (usually keep yours)
npm ci                            # in case deps changed
npm run build
# Re-apply migrations if any
cd cloudflare/worker && npm run db:migrate && npm run deploy && cd ../..
# Re-deploy the frontend (Pages auto-deploys on push; for VPS, restart systemd unit)
```

Always review the [`CHANGELOG.md`](CHANGELOG.md) for breaking changes before upgrading.
