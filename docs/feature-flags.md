# Feature flags & instance config inventory

Every switch an operator can flip, in one place: what it is called, what it
does, its values, its default, and who controls it. If a key is not in this
document, nothing reads it.

There is **one** config document per instance, and it is an admin document:

- In the repo it is `public/osler.config.json`; on a deployed instance the
  Worker stores it in R2 as `_osler.config.json`. It is **never served as a
  file** (`GET /osler.config.json` is a 404).
- Students only ever see its **public projection**: the allowlist in
  `cloudflare/worker/src/public-config-fields.ts`, applied identically by
  `GET /v1/config` and by the build (which bakes the projection into the
  bundle as `NEXT_PUBLIC_OSLER_CONFIG`). Anything not named there —
  `worker.*`, `wizard`, `$schema`, `$comment`, any future section — stays on
  the server. `npm run test:config-exposure` holds this.
- **No secrets in either document.** `cloud.apiUrl` and
  `cloud.turnstileSiteKey` are public by necessity; genuine secrets
  (`JWT_SECRET`, OAuth secrets, Turnstile's secret key, …) live in the Worker
  environment. See [environment.md §4.0](environment.md).
- Every field is optional. The client merges the projection over
  `DEFAULT_CONFIG` (`src/lib/osler/config.ts`) and never throws on a bad
  document. When cloud is on, the live `GET /v1/config` overlays the baked
  copy, so an admin flip takes effect on the next page load; a failed overlay
  fetch falls back to the last overlay the browser saw, never to a baked copy
  that would re-enable something an admin turned off.

**Who controls what:** the instance admin (web admin / native Instance
Manager / editing the document), unless a row says otherwise. A student's own
choice (theme, language, AI model, grading mode) always wins over an instance
default once they have made one.

### Build copy vs live copy — and editing it without a redeploy

There are two copies of the public half, and they answer different questions:

| Copy | Where | When it changes | What it is for |
| --- | --- | --- | --- |
| **Baked** | the public projection of `public/osler.config.json`, inlined into the frontend bundle at build (`NEXT_PUBLIC_OSLER_CONFIG`) | a rebuild/redeploy | First paint with the real site name, engine toggles and API URL — no fetch, no flash of defaults. Also the whole config of a static-only instance. |
| **Live** | the admin document in R2 (`_osler.config.json`), projected by `GET /v1/config` | an admin edit, immediately (below) | The authoritative copy on a cloud instance. The client overlays it on the baked copy at boot. |

So the repo file is the **seed and the build-time identity** (`site.url`,
`cloud.imageHosts` and the CSP are build-time only, as their rows say), and
the R2 document is what an operator actually runs. Editing the repo file of
a deployed instance changes nothing live until a rebuild; editing the live
document needs no rebuild at all.

**Editing the live document.** Only an **instance admin** may read or write
it — the document is instance-wide, so a student, a `content_admin` and a
cohort-bound `batch_admin` all get `403`, and the web panel does not offer
the config-backed sections (Sections, Plan, AI providers, Instance) to
them. The doors, all behind the one validator
(`cloudflare/worker/src/config-validation.ts`):

- `PATCH /v1/admin/config` with `{ "patch": { "<section>": { … } } }` —
  what the web panel writes. The patch deep-merges onto the **current**
  document through a conditional put (`null` deletes a key, arrays
  replace), so a toggle save cannot restore a stale copy of a section it
  does not name, and a racing billing/guest/MCP write survives it. The
  merged document is validated whole; an invalid patch refuses with `400`
  and writes nothing. Answers `{ ok, changedKeys }`.
- `PUT /v1/admin/config` — whole-document replace for the native manager
  and external tooling. Send the `ETag` from `GET /v1/admin/config` as
  `If-Match` to refuse (`409`) instead of overwriting a newer document. A
  `curriculum` section is forwarded to the curriculum document, as before.
- MCP `update_config` (admin token) — the same validator, the same refusal
  of an array, an unknown section, a wrong-typed toggle, or a secret.

**No secrets, enforced at the write.** A secret-named key (`apiKey`,
`turnstileSecret`, `relay_token`, …) anywhere in the document refuses the
write; the public names `cloud.turnstileSiteKey` and
`ai.studentKeyProviders` are exempt. The projection is the second wall: it
publishes only allowlisted fields with scalar values, known palette
fields, and passthrough sections scrubbed of secret-named keys at any
depth — so even a document stored before this check cannot publish a
nested secret. Genuine secrets stay in the Worker environment
(`wrangler secret put`).

**Cache invalidation and fallback.** A write lands in R2 first, then drops
the KV snapshot, the in-isolate memo/plan/flags, and the edge copies of
`/v1/config` + `/v1/curriculum` (best-effort per colo; the 60 s edge TTL
and the browser's stale-while-revalidate window bound the rest, so a flip
is live within a minute at the outside, usually on the next load). Every
write audits `update_config` with the sections that actually changed. If
the live document is missing or corrupt, `GET /v1/config` answers `404`
and the client falls back to the last overlay it saw, then the baked
copy — the app always boots; a corrupt stored document is never
overwritten by a patch (`500`), only replaced whole by a deliberate
`PUT`.

## 1. Public config (projected to students)

### 1.1 Identity & engines

| Key | Values | Default | Effect |
| --- | --- | --- | --- |
| `schemaVersion` | number | `1` | Informational; reserved for a future incompatible schema change. No behaviour reads it today. |
| `site.name` / `site.shortName` / `site.tagline` | string | `Osler` / `Osler` / `Medical Study Platform` | Brand mark, `<title>`, PWA name, login screen, About. |
| `site.githubRepo` | URL string | upstream repo | Surfaced in About + admin. |
| `site.organisation` | string | `Osler Team` | About + page metadata author. |
| `site.supportEmail` | string | `""` (hidden) | Support mailto in Settings → About, shown only when set. |
| `site.url` | origin string | unset | **Build-time only**: `metadataBase` for OG/Twitter images. Changing it in the live document does nothing until a rebuild. |
| `engines.<id>.enabled` | boolean | `true` (missing = on), except `exam` = `false` | The engine toggles. Ids: `quiz`, `bank`, `written`, `flashcard`, `osce`, `library`, `video`, `exam`. Off hides every student/admin surface for that engine and the Worker 404s its content routes; content is never deleted. `exam` is opt-in because it needs the dedicated `EXAMS_DB` binding. |
| `engines.<id>.label` / `.singular` / `.color` / `.icon` | string | `ENGINE_META` values | White-label overrides for an engine's name, accent colour (oklch) and lucide icon name. |

### 1.2 Themes — palettes are code, not config

The 14 curated palettes (Forest Rounds, Crimson ED, Midnight, Slate, Warm
Sand, Starlight, Sky Blue — each dark + light) plus the built-in `dark` /
`light` live in **`src/lib/osler/themes.ts`** (`BUILTIN_CUSTOM_THEMES`), not in
the config document. They used to be duplicated verbatim in
`public/osler.config.json` (~370 of its ~520 lines) and in `DEFAULT_CONFIG`;
both copies are gone.

| Key | Values | Default | Effect |
| --- | --- | --- | --- |
| `themes.default` | theme id | `"dark"` | Theme a student with no stored choice starts on. Must be `dark`, `light`, or a palette id; an unknown id falls back safely. |
| `themes.custom` | palette array | absent | **Override, not the norm.** A non-empty array replaces the built-in set wholesale. Absent **or empty** means the built-in set — empty is what older tooling wrote for "no palettes of my own", and it must never drop the built-ins. There is no spelling for "no custom themes"; name a subset instead. |

**Existing instances:** a document that still carries the old verbatim
`themes.custom` keeps rendering exactly those palettes (the override wins,
unchanged). Deleting the key — or emptying it — switches the instance to the
built-in set, which is value-identical to the old copy. The native Instance
Manager's Look tab edits the override; saving with no rows now removes the
key instead of writing `custom: []`.

Palette fields (`id`, `name`, `variant`, and optional oklch tokens such as
`primary`, `background`, `card`, `border`, `sidebar*`, …) are typed by
`CustomThemeConfig` in `themes.ts`. Derived tokens (`primary-bright`,
`primary-soft`, hover, chart colours, …) are computed by the theme provider;
`accent` should stay unset (it is the neutral hover wash). After editing any
palette run `npm run audit:colors`, `npm run audit:themes` and
`npm run audit:config-themes`.

The **UrWorld exam skin and its NBME theme are not themes** in this sense and
are not gated by any of this: they are interface modes (the student's
`interfaceMode` quiz setting: `osler` / `urworld` / `nbme`) with their own
stylesheet. The `/nbme` route is only a capture-comparison preview.

### 1.3 Instance defaults (`defaults`)

Only fields the client actually reads live here. Each seeds a student who has
not chosen yet; the student's stored choice wins afterwards.

| Key | Values | Default | Effect |
| --- | --- | --- | --- |
| `defaults.language.ui` | `en` \| `ar` | `"en"` | Starting UI language (also baked into the pre-paint script, so an Arabic-default instance never flashes LTR). |
| `defaults.language.content` | `all` \| `en` \| `ar` | `"all"` | Starting content-language filter. |
| `defaults.ai.model` | model id string | `gemini-3.5-flash-lite` | Gemini model for a student who has not picked one. |
| `defaults.ai.gatewayUrl` | URL string | `""` (direct) | AI Gateway base URL (with `/v1beta`) for browser-direct BYOK Gemini calls; the student's own key is still sent. |
| `defaults.ai.writtenGradeMode` | `decisions` \| `fast` \| `full` | `"decisions"` | How AI first marks a written answer for a new student. |

Removed in the flags audit (they had **no reader** — an admin could flip them
and nothing happened): `defaults.view`, `defaults.quiz.*`
(`questionCount`, `secondsPerQuestion`, `tutorMode`, `shuffle`),
`defaults.ai.enabled`, `defaults.ai.temperature`, and `defaults.sync.*`
(`method`, `defaultRoom` — P2P sync is off). A legacy document still carrying
them is harmless: the projection drops them and the loader ignores them.
Quiz-builder behaviour is the student's own persisted quiz settings; AI
temperature is fixed per call site.

### 1.4 Cloud, email, content data

| Key | Values | Default | Effect |
| --- | --- | --- | --- |
| `cloud.enabled` | boolean | `false` | Master switch for accounts + progress sync. Off = local-only guest app. |
| `cloud.apiUrl` | URL or `"same-origin"` | `""` | Worker address. Empty with `enabled` reads as cloud off. |
| `cloud.turnstileSiteKey` | string | unset | Public Turnstile site key; when set (and cloud is on) auth forms render the challenge. |
| `cloud.syncQbank` / `cloud.syncFlashcards` / `cloud.syncContent` | boolean | `true` | Per-kind progress-sync switches (qbank / flashcards / sessions+notes+highlights+bookmarks). |
| `cloud.imageHosts` | host list | unset | **Build-time only, not projected**: pins the CSP `img-src` to these hosts (`scripts/build-csp-headers.mjs`). Unset keeps the `https:` fallback. |
| `email.enabled` | boolean | `true` | Transactional email (reset/verify). Off hides the forms and the Worker refuses to send. |
| `curriculum` | tree/courses | empty | Admin teaching plan students import into the tracker. (Live edits go through the curriculum document; see admin guide.) |
| `contentOrder` | path → rank map | `{}` | Manual folder/pack display order, written by Content Studio. |
| `folderIcons` | path → icon-name map | `{}` | **Not projected**: the Worker stamps the icon onto manifest nodes. Written by Content Studio / MCP. |

### 1.5 Admin-only state in the same document

| Key | Values | Default | Effect |
| --- | --- | --- | --- |
| `wizard.completed` / `wizard.completedAt` / `wizard.version` | boolean / ISO time / number | `false` / — / `1` | First-run wizard state, written by the native manager. Never projected; the student app does not read it. |

## 2. Admin-only `worker.*` (never projected, except the shop window)

Read by the Worker from the same document, cached ~60 s per isolate and
invalidated on write, so a flip lands within a minute without a redeploy. The only projected part is
`worker.billing.plans[]` reduced to `id`, `name`, `priceLabel`,
`answersPerDay`, `voiceMinutesPerDay`, `storageBytes` (the pricing surface) — never `packIds`,
`paidPacks`, cohorts, or any flag below.

| Key | Values | Default | Effect |
| --- | --- | --- | --- |
| `worker.paidPlan` | boolean | `false` | Sizes the bulk-operation subrequest ledger (900 paid vs 40 free-safe) and every plan limit in [plan-limits.md](./plan-limits.md). An explicit `BULK_OP_BUDGET` var still wins, clamped to 900. Also the admin panel's auto-load default: deferred admin sections fetch on arrival on a paid instance (unless the admin explicitly turned auto-load off), and keep the click-to-load bar on a free one. The flag itself is never projected; signed-in staff receive the single boolean `instance.paidPlan` on `GET /v1/admin/me`. |
| `worker.guestEpoch` | number | `0` | Bumping it revokes every outstanding guest credential. |
| `worker.origins` | origin list | primary origin only | Extra origins the deployment answers to (cohort hosts), exact-match. |
| `worker.access.mode` | `"open"` \| `"invite"` | `"open"` | Invite-only registration. Only the literal `"invite"` turns it on; a typo stays open. |
| `worker.access.allowGuests` | boolean | `false` in invite mode | Re-allow guest credentials under invite mode. |
| `worker.access.requestsOpen` | boolean | `true` in invite mode | Offer "request access" to visitors without an invite. |
| `worker.access.requireEmail` | boolean | `false` | Refuse account creation without an email address (independent of mode). |
| `worker.access.guestRenewalDays` | number | 180 (max 3650) | How long a guest credential chain may keep renewing in invite mode. |
| `worker.cohorts.default` / `worker.cohorts.hosts` | cohort id / host → id map | single default cohort | Multi-cohort tenancy: which cohort a request host belongs to. Unmapped hosts are the default cohort. |
| `worker.billing.plans[]` | plan list (max 12) | `[]` | What is for sale: `id`, `name`, `priceLabel`, `answersPerDay` / `aiAllowance`, `voiceMinutesPerDay`, `storageBytes`, `packIds` (admin-only). |
| `worker.billing.paidPacks` | pack-id list (max 200) | `[]` | Packs sold on their own; paths under them need an entitlement. |
| `worker.billing.protection.blockCopy` / `.blockPrint` / `.blockSelect` / `.blockContextMenu` | boolean | `true` each | Paid-content copy/print/select/context-menu protection. Only an explicit `false` turns one off. |
| `worker.cache.enabled` / `.kvConfig` / `.purgeOnPublish` / `.realtimePoke` | boolean | `true` each | Edge/KV cache behaviour switches. Only an explicit `false` turns one off. |
| `worker.analytics.questionQuality` | boolean | `true` | Question-quality aggregation writes. `false` stops them. |
| `worker.analytics.learning` | `"ae"` to enable | off | Learning-points Analytics Engine writes. Anything but the exact string `"ae"` is off. |
| `worker.analytics.readFrom` / `.dataset` | `"analytics-engine"` / name | D1 / `osler_telemetry` | Read event-derived admin analytics from Analytics Engine (D1 fallback on any failure). |
| `worker.telemetry.analyticsEngine` | boolean | `false` | Client-telemetry Analytics Engine writes (needs the binding too). |
| `worker.async.emailQueue` | boolean | `false` | Send bulk email through the Queue (needs the `EMAIL_QUEUE` binding); inline otherwise, with inline fallback on enqueue failure. |
| `worker.email.provider` | `cloudflare` \| `binding` \| `relay` \| `resend` | unset = configured precedence | Which provider sends transactional mail. An unrecognized value means unset. |
| `worker.ai.gatewayUrl` | URL string | unset | AI Gateway for Worker-side (instance-key) Gemini traffic. Distinct from `defaults.ai.gatewayUrl` (browser BYOK). |
| `worker.plugins` | object | enabled, all trust levels, no revocations | Plugin governance + Anki export limits (super-admin only, Settings → Plugins & Anki): `enabled`, `allowedTrust[]`, `revoked[]` kill switch, `anki.{enabled,timezone,freeDaily,freeBatch,paidDaily,paidBatch,batchBytes,imageBytes,imagesPerCard,cardTextBytes,overrides[]}`. See [plugins.md](./plugins.md) and [plugins/anki/ANKI.md](../plugins/anki/ANKI.md). |

## 3. Not config

- **Environment variables / secrets** (Worker vars, `wrangler secret put`,
  build-time `NEXT_PUBLIC_*`): see [environment.md](environment.md) §1–2.
- **Student settings** (theme choice, language, quiz settings incl.
  `interfaceMode` osler/urworld/nbme and `writtenGradeMode`, AI model/key, blur
  effects, …) live in the student's own storage, seeded at most by §1.3.
- **P2P/network sync** is compiled off (`src/lib/osler/sync/p2p-guard.ts`);
  there is no config switch for it, which is why `defaults.sync` was removed.

## 4. Adding a flag

1. Decide public (§1) or admin-only (§2). Public means adding the field to
   `cloudflare/worker/src/public-config-fields.ts` — otherwise it silently
   never reaches the client.
2. Give it a reader, a default in `DEFAULT_CONFIG` (or the Worker's parser),
   and a row in this document, in the same change.
3. A flag with no reader is dead code: wire it or delete it. The audit that
   produced this document removed nine such keys; don't add the tenth.
