# Cloudflare adoption in Osler

This document has two parts:

1. **Shipped** — the caching foundation implemented on `feature/maximize-cloudflare-services`.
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

(That PUT replaces the whole section set — read the current config first and merge, or use the Content Studio editor.) After any write the Worker deletes the KV snapshot and clears its in-isolate flag cache, so a change takes effect on the next request. Direct R2 writes (rclone/Tauri) bypass that invalidation; the 60 s TTL bounds the delay.

Files touched: `cloudflare/worker/src/caching.ts` (new), `index.ts`, `realtime-hub.ts`, `wrangler.toml`, `src/lib/osler/cloud.ts`, `src/lib/osler/cloud/realtime.ts`.

### 1.3 What was deliberately *not* done

- No change to auth, rate limiting, sessions or token verification — KV/D0 are not authoritative for those.
- No change to the admin aggregate cache (`matchCachedAdminJson`), which keeps its own request URL keys and TTLs.
- No global fan-out to non-signed-in devices; guests have no realtime ticket and keep polling.

---

## Part 2 — Roadmap: other Cloudflare surfaces

Surveyed from the installed Cloudflare skills and the current worker. "Plan" labels are directional — confirm current quotas/pricing in the dashboard before committing. Every item below is **deferred**, not blocked by a bug.

### 2.1 High value, low risk

| Product | Fit for Osler | Plan / gating | Effort | Risk |
|---|---|---|---|---|
| **Turnstile** | Already fully wired (`TURNSTILE_ENABLED`, site key, siteverify on all auth routes) but disabled by default. Flipping it after setting `TURNSTILE_SECRET_KEY` adds free brute-force protection. | Free. Keep off locally; never enable without the secret (fail-closed would reject all auth). | Minutes | Low |
| **Cloudflare Web Analytics** | Free dashboard-only CWV/traffic data, complementing the existing D1 RUM. Needs `cloudflareinsights.com` in CSP and `spa: true` (query-param routing). | Free. | Low | Low |
| **Structured Observability** | Stable JSON fields at the Worker error boundary; sampled traces for the monolithic handler. Tail/Logpush export is separate and paid. | Logs free with limits. | Low–Med | Low |
| **Native Email Sending** | Add a 4th provider behind the existing `email.ts` abstraction (after Service Binding / relay / Resend). Same-account `send_email`, no external API key. | Paid, transactional; keep Resend/relay as free fallback. | Low–Med | Low–Med (SPF/DKIM/DMARC) |
| **AI Gateway for Gemini** | Route the existing assistant through the gateway for response caching, rate/spend limits, logs and BYOK without changing the app's model contract. | Generous free allowance; inference billed separately. Keep direct Gemini as a config fallback. | Med | Med (streaming/CSP) |

### 2.2 Bigger opportunities

| Product | Fit for Osler | Plan / gating | Effort | Risk |
|---|---|---|---|---|
| **D1 sync shards + telemetry DB** | Six sync shards and a telemetry DB are already coded (`DB_SYNC_1..6`, `DB_TELEMETRY`) with migrations and a backfill script — only the wrangler blocks are commented. Unlocking them raises the storage ceiling (row quotas stay account-wide). | Free-tier storage math; opt-in by deployment. | Low (ops) | Low |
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
