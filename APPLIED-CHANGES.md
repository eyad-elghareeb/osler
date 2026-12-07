# Applied changes

This tree is the shipped `osler-main` snapshot `f518991d` with the combined patch set applied.

- All 42 steps in `osler-combined-patches.md` are applied here. Step numbers below match that
  file.
- **Step 2 (AUTH-03, "an email change requires the current password") is applied, together with
  the client half it needed.** The owner chose the password field. The Worker now rejects an
  email change on a password account that does not present the current password, and the
  settings profile form asks for it, but only while the address in the field differs from the
  stored one. See "AUTH-03 client half" below.
- The OSS scaffolding ran **without `--force`**: the 8 new files are here, and `README.md`,
  `LICENSE` and `SECURITY.md` are exactly as shipped.
- The 41 steps changed 40 files: 29 modified, 11 created. With `APPLIED-CHANGES.md` the archive
  holds 1,038 files where the shipped zip has 1,026.

## Applied (42 items)

| Step | ID | Set | Severity | Files | Change |
|---|---|---|---|---|---|
| 1 | INJ-02 | Security | high | `tauri-admin/src/deploy.rs` | `node` is spawned with an argv array instead of through `cmd /C`; only the `npm`/`npx` shims keep cmd.exe. |
| 2 | AUTH-03 | Security | medium | `cloudflare/worker/src/index.ts`, `src/components/osler/settings/account-section.tsx`, `src/lib/osler/cloud.ts`, `src/lib/osler/i18n/en.ts`, `src/lib/osler/i18n/ar.ts`, `docs/api-reference.md` | An email change requires the current password on the Worker, and the profile form asks for it only when the address actually changes, on accounts that have one. |
| 3 | AUTHZ-01 | Security | medium | `cloudflare/worker/src/index.ts` | `GET /v1/admin/webhooks` lists explicit columns, so the HMAC signing secret never leaves the Worker. |
| 4 | AUTHZ-03 | Security | medium, needs review | `cloudflare/worker/src/index.ts` | Admin user-delete: content and webhooks re-owned, `api_tokens` and lockout rows deleted, no-op PRAGMA dropped. |
| 5 | AUTHZ-03 | Security | medium, needs review | `cloudflare/worker/src/index.ts` | Self-delete path: same cleanup, but webhooks and tokens are deleted, there is no successor to re-own them. |
| 6 | AUTHZ-04 | Security | low | `cloudflare/worker/src/index.ts` | Drops the transaction-local `PRAGMA foreign_keys` from the retention sweep batch. |
| 7 | OSS-06 | Security | medium | `cloudflare/worker/wrangler.toml` | `workers_dev = false`: the `*.workers.dev` hostname stops being a second public surface. |
| 8 | OSS-07 | Security | medium | `cloudflare/worker/src/index.ts` | `originConfigError()` refuses a public non-https `ALLOWED_ORIGIN` with a 503 that names the problem. |
| 9 | OSS-07 | Security | medium | `cloudflare/worker/wrangler.toml` | Documents the https requirement next to the shipped default (`http://localhost:3000`, still exempt). |
| 10 | SEC-04 | Security | medium, needs review | `tauri-admin/build.rs` | `build.rs` stops injecting `GH_OAUTH_CLIENT_SECRET`; only the public client id is baked in. |
| 11 | SEC-04 | Security | medium, needs review | `.github/workflows/release.yml` | `release.yml` stops writing the client secret into `tauri-admin/.env`. |
| 12 | G1 | Gemini | needs review | `src/lib/osler/gemini-transport.ts` (new) | One transport for every browser-side Gemini call: proxy when signed in, device key otherwise. |
| 13 | G2 | Gemini | needs review | `src/lib/osler/cloud.ts` | `cloud.ts` exports `resolvedApiUrl()` so the transport can find the API base. |
| 14 | G3 | Gemini | needs review | `cloudflare/worker/src/index.ts` | `GET /v1/account/gemini-key` returns `apiKey: null` plus `hasKey`, `model`, `maxWait`. |
| 15 | G4 | Gemini | needs review | `cloudflare/worker/src/index.ts` | `alt=sse` for streams, idle-derived ceiling, per-user/per-IP limit, https-only gateway, and the new `live-token` mint. |
| 16 | G5 | Gemini | needs review | `src/components/osler/ai-assistant.tsx` | The AI assistant streams through the proxy; `hasGeminiAccess()` replaces the bare local-key test. |
| 17 | G6 | Gemini | needs review | `src/components/osler/osce/gemini.ts` | OSCE patient and examiner turns stream through the proxy. |
| 18 | G7 | Gemini | needs review | `src/lib/osler/grading.ts` | Written-answer grading and photo transcription go through the proxy. |
| 19 | G8 | Gemini | needs review | `src/components/osler/qbank/quiz-view.tsx` | The quiz 'grade with AI' gates accept a cloud key, so no local key is needed. |
| 20 | G9 | Gemini | needs review | `src/components/osler/osce-studio.tsx` | OSCE voice connects with a worker-minted ephemeral token instead of the account key. |
| 21 | D01 | Frontend | medium | `next.config.ts` | Dev-server asset origins: loopback addresses plus `OSLER_DEV_ORIGINS`. |
| 22 | D02 | Frontend | high | `src/app/globals.css`, `src/components/osler/walkthrough/spotlight-walkthrough.tsx` | The walkthrough scrim stays a 20% dim instead of going opaque when blur is off. |
| 23 | D03 | Frontend | high, needs review | `public/osler.config.json` | Shipped config: `cloud.enabled` false and `apiUrl` empty. |
| 24 | D04 | Frontend | low | `src/app/layout.tsx` | The boot gate stops blaming the network for a failed hydration. |
| 25 | D05 | Frontend | low | `src/components/osler/animations-provider.tsx` | Turning animations off in-app stops the framer-motion reduced-motion warning on every boot. |
| 26 | PF-07 | Frontend | low | `next.config.ts` | `optimizePackageImports` drops the package that is not installed. |
| 27 | PF-02 | Frontend | low | `src/app/layout.tsx` | Three font files stop preloading on every route. |
| 28 | OF-01 | Frontend | medium | `src/lib/osler/precache.ts`, `src/sw.ts` | `/study-tracker/` added to both offline route lists. |
| 29 | AR-05 | Frontend | low | `src/components/osler/qbank/quiz-view.tsx`, `src/lib/osler/arabic.ts`, `src/lib/osler/text-script.ts` (new) | `hasArabic` moves to `text-script.ts`, so `/qbank/` stops pulling the Arabic shaping libraries. |
| 30 | PF-01 | Frontend | medium | `src/components/osler/ai-assistant.tsx`, `src/components/osler/combobox.tsx` (new), `src/components/osler/ui-primitives.tsx` | The `cmdk` combobox leaves the shared primitives bundle for its own module. |
| 31 | AR-02 | Frontend | medium | `src/lib/osler/storage.ts` | The IndexedDB cache hydrates its stores in parallel instead of one round trip each. |
| 32 | TY-02 | Frontend | high | `src/components/osler/admin/content-studio/convert-dialog.tsx`, `src/components/osler/admin/content-studio/converters.ts` | The convert dialog stops rendering `undefined` for the EPUB target. |
| 33 | AR-03 | Frontend | medium | `src/app/(app)/flashcards/page.tsx`, `src/app/(app)/library/page.tsx`, `src/app/(app)/notes/page.tsx`, `src/app/(app)/osce/page.tsx`, `src/app/(app)/qbank/page.tsx` | Five routes render a skeleton instead of a blank pane while the studio mounts. |
| 34 | HY-03 | Frontend | high | `next.config.ts` | `next build` fails on type errors again: `ignoreBuildErrors` removed. |
| 35 | NOTICE.md | Scaffolding | n/a | `NOTICE.md` (new) | Third-party notices: font families, content packs, the UWorld trademark point. |
| 36 | CONTRIBUTING.md | Scaffolding | n/a | `CONTRIBUTING.md` (new) | How to run it, the conventions the code follows, what a PR must pass. |
| 37 | CODE_OF_CONDUCT.md | Scaffolding | n/a | `CODE_OF_CONDUCT.md` (new) | Contributor Covenant 2.1 by reference, plus a medical-accuracy review norm. |
| 38 | bug_report.yml | Scaffolding | n/a | `.github/ISSUE_TEMPLATE/bug_report.yml` (new) | Issue form: deployment shape, sync state, RTL, console output. |
| 39 | feature_request.yml | Scaffolding | n/a | `.github/ISSUE_TEMPLATE/feature_request.yml` (new) | Issue form: problem, proposal, alternatives, engine area, constraints. |
| 40 | config.yml | Scaffolding | n/a | `.github/ISSUE_TEMPLATE/config.yml` (new) | Blank issues off, security reports routed to private advisories. |
| 41 | PULL_REQUEST_TEMPLATE.md | Scaffolding | n/a | `.github/PULL_REQUEST_TEMPLATE.md` (new) | Checklist mirroring the repo's real gates, including the Arabic and RTL rules. |
| 42 | ci.yml | Scaffolding | n/a | `.github/workflows/ci.yml` (new) | The first pull-request workflow: root lint/typecheck/build and the Worker test chain. |

## AUTH-03 client half

Step 2 alone turned an email change into a 401, because the settings form never sent a password.
The client half is the missing half, and it is deliberately narrow:

- `src/components/osler/settings/account-section.tsx`: the profile form grows a "Current password"
  field that appears only while the address in the email field differs from the stored one
  (trimmed, lowercased, `""` for no address, the same comparison the Worker makes).
- The field is gated on `account.user.hasPassword`, which is the same flag the Worker reads
  (`users.has_password`). An account that signs in with Google or a one-time code is never asked
  for a password it does not have, and the request it sends is byte-identical to the one it sent
  before.
- `currentPassword` is added to the PATCH body only when that field is shown. A display-name-only
  save, or an email save on a password-less account, keeps the old payload, so it cannot start
  failing.
- The Worker's 401 (`{ "error": "Current password is incorrect" }`) lands on the field itself:
  the input goes red, the message sits under it, focus returns to it, and the name, the address
  and the typed password all stay where they are. A 401 that is not about the password (an
  expired session) keeps the old message path.
- Strings live in both locales the app ships (`en.ts`, `ar.ts`): `settings.account.emailChangePassword`,
  `settings.account.emailChangePasswordHint`, `settings.account.currentPasswordIncorrect`.
- `docs/api-reference.md`: `PATCH /v1/account` documents `currentPassword` and its 401.

## Deliberately not applied

| Item | What it is | Why it is not here |
|---|---|---|
| `README.md`, `LICENSE`, `SECURITY.md` | The scaffolding set carries rewrites of all three. | The scaffolding was run without `--force`, so these three are byte-identical to the shipped zip. The licence-scope paragraph that the replacement `LICENSE` would carry is described in `NOTICE.md`, which is here. `SECURITY.md` is worth a two-line hand edit either way: it points reporters at a `CODEOWNERS` file that does not exist. |
| Google Sans licence | `src/fonts/google-sans-latin.woff2` is not open source and ships with no licence text. | Not a patch. Replace it (Inter, Source Sans 3, Open Sans) or clear it with the owner before any public release. `NOTICE.md` names the other bundled font families whose OFL text still has to be added under `LICENSES/`. |
| QBank "UWorld" mode | `src/components/osler/qbank/uworld/` is a 1:1 visual port of a commercial exam runner, shown to users as "UWorld". | Trademark and trade dress are not licensed by MIT. Rename, restyle or exclude before a public release. |
| BE-01, ERR-01, AUTH-01, AUTHZ-02 | Sync write CAS, webhook retries, refresh token in `localStorage`, exam listing scope. | Each needs a schema change, a client half or a product decision. The security document explains why a mechanical patch would be worse than the bug. |
| HY-01, HY-02, HY-06, TY-01, AR-01, AR-04, PF-03, PF-05, PF-06, OF-02 | Lockfile regeneration, CI on push, the `postinstall` rewrite, `noImplicitAny`, memoisation, lazy studios, PDF font subsetting, unused components, `<img>` dimensions, generated `_redirects`. | Repository settings, dependency work or restructuring that needs a machine with network access or a benchmark. Listed in the frontend document with one line each. |

## Gates run on this tree

Every row below is from a run after the AUTH-03 work, not from the 41-step tree.

| Gate | Command | Result |
|---|---|---|
| Web typecheck | `npx tsc --noEmit` (TypeScript from `npm install`) | exit 0 |
| Worker typecheck | `cd cloudflare/worker && npx tsc --noEmit` | exit 0 |
| Worker suite | `cd cloudflare/worker && npm test` | 49 files, 693 tests, all pass (26 s) |
| Lint | `npx eslint` on the 26 changed `.ts`/`.tsx` files plus the 4 AUTH-03 files | no problems |
| Route readiness | `node scripts/check-route-ready.mjs` | OK, exit 0 |
| i18n parity | `node scripts/audit-i18n-parity.mjs` | OK: 5317 en keys, 5317 ar keys, every referenced key present |
| Bundle round trip | `node scripts/audit-bundle-roundtrip.mjs` | OK |

## Gates not run

| Gate | Why | What it covers |
|---|---|---|
| `npm run build` (`next build`) | Started here and was still compiling when the sandbox's per-command limit killed it. Not a build error. | The whole web app, including the prebuild audits and `scripts/build-sw.js`. Run it first. |
| `cargo check` in `tauri-admin` | No Rust toolchain in the sandbox that built this archive. | `deploy.rs` (INJ-02) and `build.rs` (SEC-04). |
| Browser and visual checks | No dev server, no browser. | The D02 scrim with blur off, the D05 animations toggle, the AR-03 skeletons at 6x CPU throttle, the PF-01 combobox with the keyboard. |
| Live Gemini calls | Needs a real account key on a deployed Worker. | `POST /v1/account/gemini/live-token` and the `alt=sse` proxy path. |

## How this tree was built

```bash
unzip -q "osler-main (10)-f518991d-a9c8c34a.zip"
cd osler-main
# apply the 42 diffs from osler-combined-patches.md in order, step 2 included
```

Every diff applied with `patch -p1`: 42/42, no rejects, no fuzz, no `.orig`. Seven hunks report an
offset because an earlier patch in the same file moved the lines; offsets are expected, fuzz is
not.

The AUTH-03 client half went on top from `osler-auth03-completion.md`: five diffs, `patch -p1` and
`git apply` both clean, no offsets, and the result is byte-identical to the tree those gates ran
on.

Nothing was deployed, no migration ran, no live system was touched.
