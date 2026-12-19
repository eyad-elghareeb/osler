# Cloudflare adoption in Osler

This document has two parts:

1. **Shipped** — the caching foundation (`feature/maximize-cloudflare-services`) and the Stage-2 free/paid-service work (`feature/cloudflare-stage2`).
2. **Roadmap** — the other Cloudflare surfaces we surveyed, with fit, plan constraints, and why they were deferred.

The guiding rule for both: **core behaviour must work on Workers Free**. A paid service is either optional behind a binding/config flag, or has a free fallback that keeps the app correct (only slower or less instant).

---

## Part 1 — Shipped: caching foundation

### 1.1 What changed

| Change | Why | Free behaviour |
|---|---|---|
| **Canonical Cache API keys** (`src/caching.ts`) | The Cache API keys on the full request URL. Students and admin publish could arrive on different hosts, so a publish could not reconstruct the key to evict it and freshness was TTL-only. All public content, manifest and version cache keys now use one fixed origin (`https://osler-cache.internal`) as a *key only* — nothing is fetched from it. | Same cache, same TTLs; eviction now works. |
| **Evict on publish** | `propagateContentVersion()` deletes the canonical version-stamp and all five category-manifest entries **after** the new manifest is in R2 (never before — poking clients at a not-yet-written manifest would negative-cache a 404). Versioned `?v=` assets are immutable and need no eviction; range slices are media that publishing never rewrites. | `caches.default.delete()` is free. |
| **Realtime content poke** | `UserSyncHub` gained `notifyContent(version)`; the publish path sends it to devices with an active session (bounded to 250 users with a 1.5 s per-RPC timeout so a hung hub cannot stall the publish). The browser invalidates its content version immediately instead of waiting up to 180 s. | No DO/socket → the normal 180 s poll still works. |
| **KV read-through config cache** (optional `CONFIG_CACHE` KV binding) | `_osler.config.json` was re-read from R2 on many code paths and once per isolate. With KV it becomes one shared, 60 s TTL snapshot; every config write deletes the key. KV is **never** used for sessions, tokens or auth decisions — those stay in D1. | No KV binding → byte-for-byte previous R2 reads. |
| **Config flags** | `worker.cache` in the admin config: `enabled`, `kvConfig`, `purgeOnPublish`, `realtimePoke`. All default to `true`, so an instance that never sets them is unchanged. Admin config writes invalidate the KV snapshot and reset the in-isolate flag cache. | Set any flag to `false` to opt out on any plan. |

### 1.2 Operator notes

```toml
# cloudflare/worker/wrangler.toml — optional, free-plan safe
[[kv_namespaces]]
binding = "CONFIG_CACHE"
id = "<KV namespace id>"
```

```jsonc
// _osler.config.json (admin/R2 config) — all optional, all default true
{
  "worker": {
    "cache": {
      "enabled": true,          // master switch for public content/manifest/version edge cache
      "kvConfig": true,         // use the KV config snapshot when bound
      "purgeOnPublish": true,   // delete canonical keys after a publish
      "realtimePoke": true      // poke connected devices after a publish
    }
  }
}
```

The `worker` top-level key was already in the admin config PUT allowlist (`index.ts`), so this needs no new endpoint. `wrangler.vitest.toml` intentionally has no KV binding; tests exercise the R2 fallback.

**How an admin actually writes these flags:** the Worker reads `_osler.config.json` from **R2**, not the static `public/osler.config.json` bundled with the app. Edit the R2 document through the Content Studio raw config editor, the admin `PUT /v1/admin/config` endpoint, or the `update_config` MCP tool — adding a `worker` section to the static file has no effect. A quick raw write:

```bash
curl -X PUT https://<worker>/v1/admin/config \
  -H "Authorization: Bearer <admin-token>" -H "Content-Type: application/json" \
  -d '{"worker":{"cache":{"enabled":true,"kvConfig":false,"purgeOnPublish":true,"realtimePoke":true}}}'
```

(That PUT replaces the whole section set — read the current config first and merge, or use the Content Studio editor.) After any write the Worker deletes the KV snapshot and clears its in-isolate flag cache, so a change takes effect on the next request. Direct R2 writes (rclone, or the desktop app's deploy scripts) bypass that invalidation; the 60 s TTL bounds the delay.

Files touched: `cloudflare/worker/src/caching.ts` (new), `index.ts`, `realtime-hub.ts`, `wrangler.toml`, `src/lib/osler/cloud.ts`, `src/lib/osler/cloud/realtime.ts`.

### 1.3 What was deliberately *not* done

- No change to auth, rate limiting, sessions or token verification — KV/D0 are not authoritative for those.
- No change to the admin aggregate cache (`matchCachedAdminJson`), which keeps its own request URL keys and TTLs.
- No global fan-out to non-signed-in devices; guests have no realtime ticket and keep polling.

---

### 1.4 Stage 2 — Turnstile hardening, observability, cron split, telemetry, queues and BYOK gateway

All Stage-2 additions are **additive and default-off/default-absent** where they cost anything. Nothing in this section changes an unconfigured instance.

| Item | What landed | Free / toggle |
|---|---|---|
| **Turnstile action + hostname binding** | The widget now renders with a fixed action (`osler-auth` for the login form, `osler-guest` for the guest dialog). `verifyTurnstile()` compares the siteverify response's `action` with the endpoint's expected action, and its `hostname` (case-insensitively) with the hostnames of the deployment's allowed origins — `ALLOWED_ORIGIN` plus any `worker.origins` — so a cohort's own hostname passes and a lookalike does not. A response that names no hostname is left to the action check. Tokens with no action still pass, so rolling the Worker first cannot lock anyone out. | Free. Only active when `TURNSTILE_ENABLED=true` and a secret is set. |
| **Structured Observability** | `[observability] enabled = true` and `[observability.traces] enabled = true` in both wrangler files. | Free with limits. Trace/OTLP export is paid and not configured. |
| **Cron split without a per-minute trigger** | A second daily `17 3 * * *` trigger runs `refreshQuestionStatsCache`; the hourly trigger keeps cleanup, scheduled publish/unpublish and the exam deadline sweep **and** still refreshes qstats at 00:00/12:00 for backwards compatibility with single-cron instances (so qstats refreshes 3×/day when both triggers are deployed). The handler branches on `event.cron`, so the daily run never duplicates hourly maintenance. No per-minute cron was added. | Free. |
| **Analytics Engine (optional sink + read path)** | `writeDataPoint()` mirror of the telemetry events D1 actually kept, behind `TELEMETRY_AE` + `worker.telemetry.analyticsEngine: true`. With `worker.analytics.readFrom: "analytics-engine"` the event-derived admin panels (overview, timeseries/visitors, web vitals, top pages, errors, API performance, AI usage) query AE SQL through the existing `CF_ACCOUNT_ID`/`CF_ANALYTICS_TOKEN` (Account Analytics Read) pair; **any failure returns null and the unchanged D1 query runs instead**. D1 stays authoritative for leaderboards/progress, qstats/counter caps and CF-limits — those are not event telemetry. | Free allowance (10M writes/month). AE retains **90 days**, so `allTimeEvents` becomes a 90-day total when the read path is on — an accepted trade-off. |
| **Queues (optional email fan-out)** | `EMAIL_QUEUE` producer + consumer. With the binding and `worker.async.emailQueue: true`, `sendEmailBatch` enqueues one job per recipient and the consumer retries (DLQ after 3 attempts). enqueue failure falls back to the inline path. | Free allowance; absent binding = existing inline batched delivery. |
| **AI Gateway, BYOK preserved** | `defaults.ai.gatewayUrl` (public config, for browser-direct calls) and `worker.ai.gatewayUrl` (R2 admin config, for the proxied key path) point Gemini traffic at a gateway **in passthrough/BYOK mode**. The user's own key is still sent with every request; the instance owner is never billed for inference. Empty = Google direct, unchanged. | Gateway caching/logs are free-ish; inference remains on the user's key. Never inject an account-owned key. |

**BYOK trust boundary:** For the Worker-proxied Gemini route, the Worker decrypts
the requesting user's saved API key and forwards it in the `x-goog-api-key`
header to the HTTPS host configured by the instance admin in
`worker.ai.gatewayUrl` (or to Google's Gemini endpoint when that setting is
empty). The instance operator therefore controls a destination that receives
users' BYOK keys and must be trusted with them. Configure only a gateway host
the operator trusts. This documents the existing proxy behavior; it does not
change it.

Stage-2 config lives in the same R2 `_osler.config.json` sections as the caching flags:

```jsonc
{
  "worker": {
    "paidPlan":   false,
    "telemetry":  { "analyticsEngine": false },
    "analytics":  { "readFrom": "d1", "dataset": "osler_telemetry" },
    "async":      { "emailQueue": false },
    "ai":         { "gatewayUrl": "" }
  },
  "defaults": { "ai": { "gatewayUrl": "" } }
}
```

Bindings are all commented in `wrangler.toml`; enable only the ones you need. `wrangler.vitest.toml` mirrors the cron and observability blocks; it has a commented KV block but no AE/Queue blocks at all (tests mock those clients directly). Note the AI gateway has **two** fields: `defaults.ai.gatewayUrl` in the public config drives browser-direct calls, while `worker.ai.gatewayUrl` in the R2 admin config drives the Worker proxy; set both to route all HTTP traffic. The Gemini **Live** WebSocket path (`osce-studio.tsx`) is not gateway-routed — AI Gateways may not support that transport, and it already uses the user's key directly.

**AE schema (v2):** blobs = `[eventType, path, metricName, browser, device, connection, detail, sessionId]`; doubles = `[value, eventTimestampMs]`; index = `sessionId` (high-cardinality, also the sampling key). Every count uses `SUM(_sample_interval)` (or `sumIf(_sample_interval, …)` — never `sumIf(SUM(…))`, which AE rejects) so sampled data stays accurate; quantiles use `quantileExactWeighted(q, value, _sample_interval)`. The writer runs in `ctx.waitUntil` after the D1 commit. Pings ARE mirrored, but `visitorsNow` counts `COUNT(DISTINCT sessionId)` across **all** events in the last 5 minutes, mirroring D1's presence touch on every accepted batch (an active tab may never send an idle ping).

To enable the AE read path: uncomment the `TELEMETRY_AE` binding, set `CF_ACCOUNT_ID` and the `CF_ANALYTICS_TOKEN` secret (Account Analytics Read — the same token the quota panel uses), set `worker.telemetry.analyticsEngine: true` AND `worker.analytics.readFrom: "analytics-engine"` in `_osler.config.json`, then deploy. Historical D1 data is not backfilled; the AE view starts from the first write. A 90-day window is all AE retains by design.

Queue delivery is **best-effort**: `sendEmailBatch` logs provider failures to `email_log` and does not throw, so the Queue's retries/dead-letter queue only help with infrastructure failures that actually throw; provider outages are recorded but not retried. There is no per-message dedup, so a redelivered job may send twice. Do not describe this as guaranteed delivery.

### 1.5 Runtime paid-plan sizing

`worker.paidPlan: true` in `_osler.config.json` is the single switch for every plan-dependent limit: it sizes every bulk-operation ledger, **and the publish-time asset copy**, to **900 subrequests/invocation** (free-safe default: 40) with no Worker redeploy. Nothing else needs to know the plan: the ledgers, the listing and copy page sizes, and the pack asset copy all size themselves from it, and an absent flag always means the free-safe value. An explicit `BULK_OP_BUDGET` var still wins but is clamped to 900 — above ~1000 subrequests a paid invocation can die mid-loop, which is worse than converging over two runs. The flag is cached 60 s per isolate and invalidated on admin config writes. This replaces the old "set a wrangler var and redeploy" workflow while keeping it as an override.

A pack's asset copy is budget-bound like any other bulk loop: one list per side plus two ops per file copied. On the free-safe ledger a 21-image pack copies 16 files in one publish and reports `assetsTruncated` (with `assetsCopied`/`assetsFailed`/`assetsSkipped` on the publish response and in the audit row). The copy is retry-safe on any plan: it lists the destination first and leaves alone every file whose etag already matches its source, so publishing the pack again copies only what is missing. A truncated copy therefore finishes on the next publish and never needs a manual copy step.

### 1.6 Stage 3 — paid-plan ergonomics and native email

| Item | What landed | Free / toggle |
|---|---|---|
| **Runtime paid-plan sizing** | `worker.paidPlan: true` in `_osler.config.json` sets every plan-dependent limit (bulk-op ledgers and the publish pack asset copy) to 900 (free default 40) with no redeploy; explicit `BULK_OP_BUDGET` still wins, clamped to 900. A truncated asset copy resumes on the next publish on any plan. | Free instances unaffected. |
| **Native Email Sending** | `EMAIL_SEND` binding is now the first provider in `email.ts` for both single sends and batch fan-out; relay/Resend remain as fallbacks. | Paid + onboarded domain; absent binding = no change. |
| **Smart Placement documented** | Commented `[placement] mode = "smart"` block with the measurement caveat (fetch-only; can move work away from users). | All plans, opt-in. |
| **D1 shard activation documented** | Exact uncomment/create/migrate/deploy recipe for the already-coded 6 sync shards + telemetry DB. | Free-tier storage math; opt-in ops. |

### 1.7 Operator recipes for the remaining paid surfaces

These are deliberately **configuration/ops changes, not code**, so a free instance is never forced onto a paid product. Apply only when the need is real.

| Surface | When to enable | Activation recipe | Watch out |
|---|---|---|---|
| **D1 sync/telemetry shards** | Growth beyond one D1 file or a need to isolate exam/analytics traffic | Uncomment the seven `[[d1_databases]]` blocks in `wrangler.toml`, create each DB (`wrangler d1 create …`), paste IDs, run `npm run db:shard`, deploy | Row quotas are account-wide; sharding multiplies storage, not read/write limits |
| **D1 read replication** | Admin analytics reads competing with student writes | Add read replication to the D1 binding in `wrangler.toml`/dashboard for `DB` (and telemetry DB) | Paid; replication is eventually consistent — never use it for auth/counter reads |
| **R2 Lifecycle rules** | Staging/export objects piling up | Bucket → Lifecycle: expire `content-staging/*` drafts after N days, noncurrent versions after M days | Never target `content-files/*` published data or `_osler.config.json` |
| **R2 Event Notifications → Queue** | Need an audit trail of every object change | Create a Queue producer, subscribe the bucket to `object-create/delete`, consumer appends to the existing audit log | At-least-once; dedupe by object key + generation |
| **Cloudflare Waiting Room** | Exam-day hall burst | Dashboard → Waiting Room on `/exams/*` and `/v1/exams/*`, set a per-user session limit | Paid; test that authenticated students pass through |
| **Cloudflare Access** | Protect `/admin/*` and the MCP endpoint | Dashboard → Access → Application with an email/IdP policy | Do NOT put it in front of `/v1/content/*` or the sync API |
| **WAF rate-limiting rules** | Abuse protection beyond the Worker's in-isolate limiters | Dashboard → WAF → Rate limiting on `/v1/auth/*` and `/v1/guest/*` | Keep the Worker's D1 lockout as the authoritative layer |
| **Cloudflare Images** | Large anatomy figures need resizing/WebP | Onboard Images, upload variants, then add a config-provided `images.accountHash` and resolve `images/<file>` through `imagedelivery.net` | Packs must stay portable — keep originals in R2 and only opt-in per instance |
| **Cloudflare Stream** | First-party video instead of YouTube/Invidious | Upload MP4 to Stream, add a new `VideoSource.type = "stream"` carrying the customer subdomain + video id, render the Stream iframe | Paid beyond allowance; CSP/player migration, captions, signed playback |
| **Vectorize + Workers AI embeddings** | Semantic "similar questions" search | Create an index, embed question stems at authoring time, query in a dedicated UI behind a config flag | Index dimensions/metric are immutable; mutations are async (no read-after-write) |
| **AI Search** | Managed RAG over library articles | Create an AI Search job over the R2 content bucket, pilot one category | Paid; freshness/cost/tenant isolation need a dedicated design |
| **Secrets Store** | Share JWT/analytics secrets between the main and email Workers | Create account secrets, switch `env.X` reads to `env.X.get()` | Touches auth paths — separate, well-tested change |
| **Smart Placement** | D1-heavy traffic from a concentrated region | Uncomment `[placement] mode = "smart"`, verify `placement_status = SUCCESS` | Fetch-only; can move work away from globally distributed users |

**Not recommended for Osler:** Cache Reserve (zone-level, long TTL and no range requests — incompatible with 30–300 s content TTLs and HTTP Range video), Browser Rendering (PDFs are generated client-side), and a Worker-side AE→SQL query through the GraphQL endpoint (use the AE SQL API client already shipped in `ae-analytics.ts`).

## Part 2 — Roadmap: other Cloudflare surfaces

Surveyed from the installed Cloudflare skills and the current worker. "Plan" labels are directional — confirm current quotas/pricing in the dashboard before committing. Every item below is **deferred**, not blocked by a bug.

### 2.1 High value, low risk

| Product | Fit for Osler | Plan / gating | Effort | Risk |
|---|---|---|---|---|
| **Turnstile** | Already fully wired (`TURNSTILE_ENABLED`, site key, siteverify on all auth routes) but disabled by default. Flipping it after setting `TURNSTILE_SECRET_KEY` adds free brute-force protection. | Free. Keep off locally; never enable without the secret (fail-closed would reject all auth). | Minutes | Low |
| **Cloudflare Web Analytics** | Free dashboard-only CWV/traffic data, complementing the existing D1 RUM. Needs `cloudflareinsights.com` in CSP and `spa: true` (query-param routing). | Free. | Low | Low |
| **Structured Observability** | Stable JSON fields at the Worker error boundary; sampled traces for the monolithic handler. Tail/Logpush export is separate and paid. | Logs free with limits. | Low–Med | Low |
| **Native Email Sending** | Shipped: `EMAIL_SEND` binding is now the highest-precedence provider in `email.ts` (single sends and batch fan-out both use it), with the relay/Resend paths unchanged as fallbacks. | Paid, transactional. Onboard the sender domain first (`npx wrangler email sending enable <domain>`), add `[[send_email]] name = "EMAIL_SEND"`, set `EMAIL_FROM`. | Done | Deliverability setup |
| **AI Gateway for Gemini** | Route the existing assistant through the gateway for response caching, rate/spend limits, logs and BYOK without changing the app's model contract. | Generous free allowance; inference billed separately. Keep direct Gemini as a config fallback. | Med | Med (streaming/CSP) |

### 2.2 Bigger opportunities

| Product | Fit for Osler | Plan / gating | Effort | Risk |
|---|---|---|---|---|
| **D1 sync shards + telemetry DB** | Six sync shards and a telemetry DB are already coded (`DB_SYNC_1..6`, `DB_TELEMETRY`) with migrations and a backfill script — only the wrangler blocks are commented. Unlocking them raises the storage ceiling (row quotas stay account-wide). **Activation:** uncomment the seven blocks in `wrangler.toml`, fill the IDs from `wrangler d1 create`, run `npm run db:shard`, deploy. The worker transparently falls back to the core DB when they are absent, so this is a pure ops change. | Free-tier storage math; opt-in by deployment. | Low (ops) | Low |
| **Split cron schedules** | One hourly trigger currently runs cleanup + scheduled publish/unpublish + exam sweep + twice-daily stats. Dedicated schedules (per-minute exam deadline sweep, daily rollups) reduce latency and wasted hourly runs. | Free; handler can no-op from config. | Low–Med | Low |
| **Queues + Workflows** | Buffer bulk content adopt/backfill/copy and exam-release email fan-out; replace the `BULK_OP_BUDGET` request-path loops with durable, replay-safe jobs and a DLQ. | Free allowance, paid beyond. Gate behind binding presence; keep inline loops as fallback. | Med–High | Med (at-least-once idempotency) |
| **Analytics Engine** | Move RUM/telemetry off D1's 100 K rows/day write ceiling with `writeDataPoint()`. Caveat: its SQL API cannot be queried from a Worker, so admin panels need a separate/cached query path. | Free allowance, paid beyond; keep D1 tables as fallback. | Med | Med |
| **Durable Object alarms / atomic rate limits** | The existing per-user SQLite DO could own deadline sweeps and token-bucket rate limits (D1 write pressure is significant). Never make a single global DO. | Free-tier eligible. | Med | Med |
| **Images** | Resize/WebP/responsive variants for R2-hosted anatomy figures, keeping originals in R2. | Free allowance, paid beyond. | Med | Low |
| **Vectorize + Workers AI** | "Similar questions" / related cards via embeddings. Index dimensions/metric are immutable; plan the schema first. | Free allowance, paid beyond. Config-gated. | High | Med–High |
| **AI Search** | Managed RAG over R2 library articles and question banks ("ask your notes"). Highest product upside, highest cost/freshness complexity. | Paid / check availability; pilot one category. | High | High |
| **Basin (Iceberg + SQL)** | R2 Iceberg tables plus Basin SQL is a *queryable* path for telemetry — it directly addresses the Analytics Engine caveat that its SQL API cannot be called from a Worker. Very new; pricing/availability unconfirmed, so defer and re-check before adopting. | New / confirm availability. | High | Med–High |
| **K2 Streams** | Durable producer/consumer log; another candidate buffer for the RUM event stream that currently hits D1's 100 K rows/day ceiling. Very new; defer pending availability. | New / confirm availability. | Med–High | Med |
| **Waiting Room** | Queue arrivals during exam-day hall bursts instead of shedding them with rate limits. Zone-level dashboard configuration. | Paid; config only, no code. | Low | Low |
| **Cloudflare Access** | Put an identity gate in front of the admin panel, which holds powerful content/config tools. | Free tier for core Access policies. | Med | Med |
| **Stream** | First-party HLS video with signed playback, captions, thumbnails; removes YouTube/Invidious dependency and gives proper range support. | Paid beyond allowance. Large content/player/CSP migration. | High | High |
| **Workers Static Assets** | Cloudflare now recommends Workers Static Assets for new apps. Osler's Pages + query-param routing works; consider only as a deliberate migration. | All plans. | High | High |

### 2.3 Explicitly not recommended

- **Cache Reserve** — paid, zone-level, needs TTL ≥ 10 h and **no range requests**. Osler's content uses 30–300 s TTLs and serves media with `accept-ranges`, so it is incompatible and offers no code-level benefit.
- **Secrets Store for auth secrets** — requires async `env.SECRET.get()` across auth paths; useful hardening but a separate, well-tested change.
- **Browser Rendering for PDFs** — exports are client-side jsPDF; no server rendering need today.

### 2.4 Gating policy

1. Free-tier baseline: Workers Cache, D1, R2, one SQLite DO, cron, Turnstile, Web Analytics, and Worker Logs (add `[observability]` with `enabled = true` and `traces.enabled = true` to `wrangler.toml`; logs are free with limits, trace/OTLP export is paid).
2. Paid/add-on integrations go behind an **optional binding** (absent ⇒ fallback) or a **config flag** defaulting to the free path.
3. KV stays non-authoritative: config, flags and caches only — never sessions, tokens or atomic counters.
4. Re-run the project audits (`audit:i18n`, `audit:colors`, `audit:themes`, worker tests) whenever a provider or config shape changes; add UI strings to both `en` and `ar`.
