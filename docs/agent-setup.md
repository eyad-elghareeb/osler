# Agent setup guide — "set up an Osler instance for me"

A short, link-first runbook for an AI agent asked to deploy an Osler instance. It should **read the linked pages, follow the canonical steps, and confirm each verification** rather than inventing its own deployment recipe.

English · العربية *(translation in progress)*

## The prompt

> Fork `https://github.com/eyad-elghareeb/osler`, configure it for our organisation, deploy the frontend and Worker on Cloudflare's free tier, create the first admin, and report what you did and how to verify it.

## Every operation has a CLI

Setup is one of the operational jobs; all of them — local run, deploy,
migrations, content publishing, backup/restore, health — are indexed with
exact commands, safety defaults (dry-run until `--live`), and verification
steps in [agent-operations.md](agent-operations.md). Start with
`npm run osler -- ops --json`.

## Checklist

1. **Prerequisites** — Node.js 22 (`.nvmrc`), npm, Git, a Cloudflare account, and `npx wrangler login`. Fork the repo; see [SELF-HOSTING.md](../SELF-HOSTING.md) §1–2 and [forking.md](forking.md).
2. **Decide identity and engines** — edit `public/osler.config.json`: `site.*`, `engines.*`, `themes.*`, `defaults.*`, `cloud.*`. The schema is [`src/lib/osler/config.ts`](../src/lib/osler/config.ts); full variable reference in [environment.md](environment.md). This file is **public** — never put secrets in it.
3. **Capacity check** — read [hosting-costs.md](hosting-costs.md). Default to Cloudflare free; only enable the paid plan when a documented limit is actually hit.
4. **Deploy the backend** — follow [SELF-HOSTING.md](../SELF-HOSTING.md) §4 steps 1–5 exactly: authenticate, create D1, set `ALLOWED_ORIGIN`/`WORKER_URL`, set `JWT_SECRET` via `wrangler secret put`, apply migrations, deploy the Worker. Create the optional R2 bucket if the web content admin will be used.
5. **Deploy the frontend** — `npm run generate-manifests && npm run build && npx wrangler pages deploy out --project-name <name>`. Set `cloud.apiUrl` in the config and redeploy. Verify the app opens and Settings → Sync sees the backend.
6. **Create the first admin** — registration does not grant admin. Follow §4 step 8 and verify the admin panel appears.
7. **Verify the stack** — `/v1/health` returns ok; register/login; sync progress between two browsers; admin → Analytics renders. The Cloudflare Free Tier quota panel additionally needs `CF_ANALYTICS_TOKEN` (with D1 → Read); see SELF-HOSTING §4 step 4. See §4 step 9 for the full checklist.
8. **Connect agents** — give operators [mcp.md](mcp.md) for the MCP tool suite and [the content authoring skill](../skills/osler-content-authoring/SKILL.md). The curriculum is a dedicated R2 document edited in the web admin (Admin → Curriculum); see [curriculum sync](#note-curriculum-and-config) below.

## Guardrails for the agent

- **Do not run bulk admin endpoints in loops or on a schedule.** `backfill`, `gc-orphans`, `regenerate-manifest` and folder renames are expensive and destructive. See [bulk-ops-runbook.md](bulk-ops-runbook.md) and [rclone-direct-upload.md](rclone-direct-upload.md).
- **Do not put secrets in `osler.config.json`** — it is served from the web root. Use `wrangler secret put`; see [environment.md](environment.md) §4.0.
- **Do not delete content folders to change names** — uids change and student progress resets.
- **Respect the repository conventions** in [AGENTS.md](../AGENTS.md) when changing code, including paired EN/AR strings for any new UI text.
- **Report commands and verification output** — the operator needs the URLs, database ids and project names you chose.

## Note: curriculum and config

The teaching plan is no longer only a `curriculum` section inside `osler.config.json`; it is an R2 document (`_osler.curriculum.json`) exposed via `/v1/curriculum` and the MCP `curriculum_read` / `curriculum_write` tools. The web admin's Curriculum editor is the authoring surface. The desktop Config Editor preserves the nested tree but only edits the legacy flat `courses` mirror — see [desktop-app.md](desktop-app.md).

## See also

[cloudflare-full-setup-agent.md](cloudflare-full-setup-agent.md) (full computer-use runbook) · [SELF-HOSTING.md](../SELF-HOSTING.md) · [hosting.md](hosting.md) · [hosting-costs.md](hosting-costs.md) · [deployment.md](deployment.md) · [mcp.md](mcp.md) · [docs index](README.md)
