# Osler documentation

English · [العربية](README.ar.md) *(translation in progress)*

This folder contains the complete documentation for the Osler medical study platform. Start with the guides most relevant to your role, then dive deeper as needed. The root [README](../README.md) is deliberately short; this index is the canonical catalog of detail pages. The overview, hosting-costs and agent-setup pages are English-first and marked "translation in progress" until their Arabic mirrors land.

> **Source repository:** <https://github.com/eyad-elghareeb/osler> · **License:** MIT

## Getting started

| If you want to… | Read this first |
| --- | --- |
| Start a full instance from zero, step by step | [`../SELF-HOSTING.md`](../SELF-HOSTING.md) ([Arabic](../SELF-HOSTING.ar.md)) |
| Fork and deploy to your own Cloudflare by pushing `main` | [`fork-deploy.md`](./fork-deploy.md) ([Arabic](fork-deploy.ar.md)) |
| Hand an agent the task of setting up an instance | [`agent-setup.md`](./agent-setup.md) |
| Have an agent with computer use set up Cloudflare end to end | [`cloudflare-full-setup-agent.md`](./cloudflare-full-setup-agent.md) |
| Run any operational job (setup, deploy, migrations, content, backup, health) from a terminal or an agent | [`agent-operations.md`](./agent-operations.md) |
| Understand free-tier limits, DAU capacity and D1 cost traps | [`hosting-costs.md`](./hosting-costs.md) |
| Get the full capability / tech-stack overview | [`overview.md`](./overview.md) |
| Back up an instance, or prove a restore works before you need it | [`instance-backup-and-restore.md`](./instance-backup-and-restore.md) |
| Prove a fresh instance and an upgrade work, entirely locally | [`local-instance-trial.md`](./local-instance-trial.md) |
| Compare hosting targets before deciding | [`hosting.md`](./hosting.md) |
| Fork & customise Osler for your school | [`forking.md`](./forking.md) |
| Understand the security model | [`security.md`](./security.md) |
| Use the admin panel | [`admin-guide.md`](./admin-guide.md) |
| Integrate against the Worker API | [`api-reference.md`](./api-reference.md) |
| Configure environment variables | [`environment.md`](./environment.md) |
| Operate the desktop app | [`desktop-app.md`](./desktop-app.md) |

## Document index

| Document | Audience | Description |
| --- | --- | --- |
| [`recent-systems.md`](./recent-systems.md) | Everyone / Developers | Map of the December 2026 dev systems: next-action strips, cohorts, sync delta push, flags/themes, agent CLI, native wizard, admin assistant, accessibility — and what is still unproven. |
| [`architecture.md`](./architecture.md) | Everyone / Developers | System architecture with Mermaid diagrams: components, data, content/qid, auth/sync and exam flows, security boundaries. |
| [`overview.md`](./overview.md) | Everyone | Engine catalog, platform capabilities, technology stack and repository layout moved out of the root README. |
| [`agent-setup.md`](./agent-setup.md) | AI agents & operators | Prompt-ready checklist for "set up an Osler instance for me", with guardrails and links to the canonical steps. |
| [`cloudflare-full-setup-agent.md`](./cloudflare-full-setup-agent.md) | AI agents & operators | Complete Cloudflare setup runbook for an agent with computer use (browser + terminal): account, D1/R2, migrations order, secrets, Worker/Pages deploy, domain/DNS, Google/Turnstile/email, first admin, content, smoke tests, free-tier limits — with user-only steps and untested parts marked. |
| [`agent-operations.md`](./agent-operations.md) | AI agents & operators | The operations index: every job (setup, local, verify, health, deploy, migrations, content, backup/restore), its `osler` CLI command, safety default, and verification step. |
| [`cli.md`](./cli.md) | Operators | The desktop app's `osler` command: deploy/migrate/update/status via GitHub workflows for an instance folder. |
| [`hosting-costs.md`](./hosting-costs.md) | Operators | Consolidated free-vs-paid limits, ~200–300 DAU sizing, and the D1 anti-patterns that make a free instance expensive. |
| [`mcp.md`](./mcp.md) | AI agents & developers | MCP server scopes, client setup, tool catalog, asset uploads and content standards. |
| [`cloudflare-analytics.md`](./cloudflare-analytics.md) | Operators | Live quota panel, internal write caps, free-tier limits and D1 sharding. |
| [`cloudflare-static-worker.md`](./cloudflare-static-worker.md) | Developers | Static-export plus Worker architecture and free-tier constraints. |
| [`rclone-direct-upload.md`](./rclone-direct-upload.md) | Operators | Bulk R2/MCP upload loops and the free-vs-paid op budgets. |
| [`bulk-ops-runbook.md`](./bulk-ops-runbook.md) | Operators | Guard rails for backfill, adopt, GC and other bucket-wide operations. |
| [`privacy-policy.md`](./privacy-policy.md) | Everyone | Data handling, analytics, third-party integrations and your rights. |
| [`terms-of-service.md`](./terms-of-service.md) | Everyone | Terms of use. |
| [`hosting.md`](./hosting.md) | Operators | All hosting options (Cloudflare, Vercel, VPS, Docker, static), custom domains, post-deploy verification, monitoring, upgrades. |
| [`skills/osler-content-authoring.md`](./skills/osler-content-authoring.md) | Content authors & agents | The content-authoring skill for MCP-driven packs, images and chapters, with the question-quality, markdown, figure and explanation rules (§6-§9). |
| [`forking.md`](./forking.md) | Fork maintainers | Fork workflow, white-labelling, keeping in sync with upstream, resolving merge conflicts, contributing back. |
| [`fork-deploy.md`](./fork-deploy.md) ([Arabic](fork-deploy.ar.md)) | Fork maintainers | Push-to-deploy a fork to its own Cloudflare account: one GitHub secret, token permissions, runtime secrets, agent patch flow, rollback. |
| [`demo-content.md`](./demo-content.md) | Fork maintainers / Content authors | The bundled demo packs under `public/osler-content/`, which schema corners each one exercises, and the qid/manifest/validation rules for changing them. |
| [`deployment.md`](./deployment.md) | Operators / DevOps | Per-host deployment runbooks (Cloudflare Pages+Worker, Vercel, VPS, Docker, GitHub Pages, Netlify), CI/CD pipelines, blue/green & canary, rollback procedures. |
| [`security.md`](./security.md) | Operators / Security teams | Threat model, authentication, RBAC, CORS, security headers, rate limiting, audit logging, hardening checklist, known limitations. |
| [`admin-guide.md`](./admin-guide.md) | Admins | Walkthrough of every admin page, common workflows, D1 SQL cheatsheet, troubleshooting. |
| [`api-reference.md`](./api-reference.md) | Developers | Full HTTP API reference for the Worker — public, user, sync, and every admin endpoint (content studio, pipeline and batches, question banks, qbank analysis, access and invites, search, tickets, email, analytics, instance), with request fields, response schemas, curl examples and the error cases each handler really returns. |
| [`cloudflare-backend.md`](./cloudflare-backend.md) | Operators / Developers | Worker backend overview, deployment steps, Google Sign-In config, environment variables, sync behavior. |
| [`environment.md`](./environment.md) | Operators / Developers | Complete reference for all env vars, `osler.config.json` schema, `wrangler.toml` config, hardcoded constants, validation rules, precedence. |
| [`feature-flags.md`](./feature-flags.md) | Operators / Developers | Every feature flag and config switch: name, purpose, values, default, who controls it; public projection vs admin-only `worker.*`; themes live in code, not config. |
| [`decisions-grading.md`](./decisions-grading.md) | Developers / Operators | Gemini Decisions essay grading: how the dormant path works, credential handling on both transports, fallback rules, and what enabling it still requires. |
| [`local-instance-trial.md`](./local-instance-trial.md) | Operators / Developers | The disposable-instance trial run locally: every migration chain from zero, HTTP smoke through `wrangler dev`, restart persistence, pre-cohort and main-schema upgrades in place, and what local proof cannot claim. |
| [`instance-backup-and-restore.md`](./instance-backup-and-restore.md) | Operators | What an instance holds, how the D1 half and the R2 half are each backed up and restored, the scratch rehearsal that proves the procedure, and the rules that keep production out of a rehearsal. |
| [`updates/`](./updates/README.md) | Operators / Contributors | Every change between `main` and `dev` up to `fe8b6ec5`, by area: migrations, breaking changes, each new system, and what is still unproven. |
| [`troubleshooting.md`](./troubleshooting.md) | Everyone | Symptom → cause → fix for ~80 common issues across build, deploy, auth, admin, sync, PWA, content, performance. |
| [`desktop-app.md`](./desktop-app.md) | Operators | The desktop app: what replaced the Tauri one, what the Windows setup installs, and what a machine still on 0.5.0 does. |
| [`contributing.md`](./contributing.md) | Contributors | Dev setup, coding conventions, i18n rule, git workflow, adding content packs / engine plugins / admin endpoints, releasing. |
| [`design-library-roadmap.md`](./design-library-roadmap.md) | Designers / Contributors | Decision framework and integration rules for bringing curated motion, form, analytics, and marketing components into Osler without fragmenting its design system. |
| [`routing-migration-plan.md`](./routing-migration-plan.md) | Developers | Historical v0.2 routing and cookie-auth migration notes. Current static-export routing and sessions are documented in [`cloudflare-static-worker.md`](./cloudflare-static-worker.md) and [`security.md`](./security.md). |
| [`rust-wasm-candidates.md`](./rust-wasm-candidates.md) | Developers | Deferred Rust/WASM decision record: why the Worker is not migrated, the candidate list (apkg builder, small kernels, selective gate ports, osler-core), measurement gates, risks and first spikes. |

## Related files outside `docs/`

| File | Purpose |
| --- | --- |
| [`../README.md`](../README.md) | Short project introduction and entry points. |
| [`../README.ar.md`](../README.ar.md) | Arabic README. |
| [`../SELF-HOSTING.md`](../SELF-HOSTING.md) | Canonical A-to-Z guide: start a full instance from zero (Cloudflare, step by step), white-labelling, sharding, updates. |
| [`../SELF-HOSTING.ar.md`](../SELF-HOSTING.ar.md) | Arabic setup guide. |
| [`../AGENTS.md`](../AGENTS.md) | Architecture & conventions for AI agents and contributors. |
| [`../SECURITY.md`](../SECURITY.md) | Vulnerability disclosure policy. |
| [`../CHANGELOG.md`](../CHANGELOG.md) | Release notes. |
| [`../LICENSE`](../LICENSE) | MIT license. |
| [`../cloudflare/worker/README.md`](../cloudflare/worker/README.md) | Worker-specific deployment summary. |
| [`../native-instance-manager/STATE.md`](../native-instance-manager/STATE.md) | What the desktop app has proven, and what it has not. |

## Quick links to common tasks

- **Deploy to Cloudflare**: [`hosting.md` §3](./hosting.md#3-option-a-cloudflare-pages-static--worker-backend-recommended)
- **Configure Google Sign-In**: [`cloudflare-backend.md` §Google Sign-In Configuration](./cloudflare-backend.md#google-sign-in-configuration)
- **Promote the first admin user**: [`admin-guide.md` §4](./admin-guide.md) or [`hosting.md` §3 Step 3](./hosting.md#step-3-create-your-first-admin-user)
- **Reset a user's password as admin**: [`admin-guide.md` §7](./admin-guide.md)
- **Investigate suspicious admin activity**: [`admin-guide.md` §12](./admin-guide.md) → "Investigate suspicious activity"
- **Put admin behind Cloudflare Access**: [`security.md` §5](./security.md#5-admin-panel-security) → "Cloudflare Access integration"
- **Set up rate limiting rules in Cloudflare**: [`security.md` §7](./security.md#7-rate-limiting--abuse-prevention)
- **Back up D1**: [`hosting.md` §11](./hosting.md#11-operating--monitoring) → "Backups"
- **Upgrade your instance**: [`hosting.md` §12](./hosting.md#12-upgrading-your-instance) or [`forking.md` §5](./forking.md#5-keeping-your-fork-in-sync-with-upstream)
- **Resolve a merge conflict on osler.config.json**: [`forking.md` §6](./forking.md#6-resolving-common-merge-conflicts)
- **Find the right environment variable**: [`environment.md` §10](./environment.md) → "Quick-reference cheat sheets"
- **Report a security vulnerability**: [`../SECURITY.md`](../SECURITY.md)
- **Contribute a bug fix**: [`contributing.md`](./contributing.md)
