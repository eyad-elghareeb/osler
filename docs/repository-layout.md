# Repository layout

The root is kept as small as the tooling allows: `README.md` and `LICENSE`
are the only documents meant to be read from the root listing. Everything
else either lives in a folder or is a technical file a tool expects at the
root and would not find anywhere else.

## Moved out of the root

| Was | Now | Why there |
| --- | --- | --- |
| `CONTRIBUTING.md` | `.github/CONTRIBUTING.md` | GitHub surfaces it from `.github/` exactly as from the root |
| `SECURITY.md` | `.github/SECURITY.md` | GitHub's security-policy lookup checks `.github/` |
| `CODE_OF_CONDUCT.md` | `.github/CODE_OF_CONDUCT.md` | Same community-file lookup as above |
| `README.ar.md` | `docs/README-ar.md` | Arabic README; `docs/README.ar.md` is the docs index, so the name differs on purpose |
| `SELF-HOSTING.md`, `SELF-HOSTING.ar.md` | `docs/SELF-HOSTING.md`, `docs/SELF-HOSTING.ar.md` | Guides belong with the rest of the docs |
| `CHANGELOG.md` | `docs/CHANGELOG.md` | Release notes |
| `DESIGN.md`, `PRODUCT.md` | `docs/DESIGN.md`, `docs/PRODUCT.md` | Design/product references |
| `NOTICE.md` | `docs/NOTICE.md` | Attribution notices; `LICENSE` itself stays in the root |
| `Caddyfile` | `docs/examples/Caddyfile` | A sample for the Compose examples in the deployment docs |
| `.env.example` | `docs/examples/.env.example` | A template to copy to `.env.local`, not a live config |

## Technical files that must stay in the root

These are not documentation; moving them breaks the tool that reads them.

| File | Read by |
| --- | --- |
| `package.json`, `package-lock.json` | npm; every script, CI job, and deploy starts here |
| `tsconfig.json` | TypeScript and Next.js path aliases (`@/*`) |
| `next.config.ts` | Next.js build |
| `eslint.config.mjs` | ESLint flat config discovery |
| `postcss.config.mjs` | PostCSS/Tailwind pipeline |
| `components.json` | shadcn/ui CLI component registry config |
| `.gitignore`, `.gitattributes` | Git itself |
| `.nvmrc` | Node version managers and CI setup-node |
| `AGENTS.md` | Coding agents discover project conventions from the root `AGENTS.md`; moving it would silently drop those instructions |

Dotfiles (`.gitignore`, `.gitattributes`, `.nvmrc`) are already hidden in
most file listings; the rest are the build entry points a visitor expects
in a JavaScript repository.

## Top-level `plugins/`

Every plugin — official or community — is one folder in `plugins/`,
and the folder root is the installable package (`manifest.json` +
`README.md` + optional `LICENSE`, exactly the drag-and-drop ZIP).
Official manifests there are the single source of truth the Worker
imports; first-party host-surface code lives in each plugin's `src/`,
schemas in `plugins/_schema/`, and the host runtime (site code, not a
plugin) in `plugins/_host/`. See `plugins/README.md`.
