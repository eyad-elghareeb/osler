# Osler AI worker

A standalone Cloudflare Worker that owns everything provider-shaped in Osler:
the provider keys, the model catalog, the request builder, retries, the AI
Gateway call, the streaming relay, and the logging policy.

The main `osler-cloud` worker reaches it over a **private service binding** and
nothing else. There is no public URL, no route and no `workers_dev` hostname, so
the only process that can call it is a Worker on the same Cloudflare account.

## Why a separate worker

- **Provider keys stop existing in the main worker.** It holds the encryption
  secret, the decrypt path and the proxy today; after the split it never sees a
  provider key, so a bug in the largest surface on the instance cannot leak one.
- **It deploys on its own**, without touching the app API.
- **One AI worker can serve more than one instance** when the same owner runs
  several.

What it deliberately does **not** own: session identity, per-user quota, the
usage ledger and the admin settings. Those need the user table and the database
the rest of the app writes, so they stay in the main worker. This worker is told
who is calling and who is paying; it does not decide either.

## Deploy

```bash
cd cloudflare/ai-worker
npm install

npx wrangler secret put AI_WORKER_TOKEN        # shared with the main worker
npx wrangler secret put AI_KEY_ENCRYPTION_KEY  # node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
npx wrangler secret put AI_GATEWAY_TOKEN       # optional, only for an AI Gateway

npx wrangler deploy
```

Then bind it from the main worker (see the commented `[[services]]` block in
`cloudflare/worker/wrangler.toml`) and set the same `AI_WORKER_TOKEN` there.
The Instance Generator does all of this in one step for generated instances.

## Routes

All routes require `x-osler-ai-token` and `x-osler-ai-contract: 1`.

| Route | Purpose |
| --- | --- |
| `GET /health` | Liveness plus which secrets are configured (never their values) |
| `POST /chat` | One completion: key resolution, provider call, streaming relay, usage |
| `GET/PUT/DELETE /keys/instance` | The instance's own provider key, write-only |
| `GET/PUT/DELETE /keys/user` | A student's provider key, write-only |

## Tests

The pure modules (catalog, request builder, gateway headers, cache policy, retry
policy, usage relay) are covered by `cloudflare/worker`'s suite:

```bash
cd cloudflare/worker && npm run test:ai
```

They live there because that suite already has the toolchain installed; this
package deliberately installs no test runner of its own.

## Funding rules this worker enforces

1. A call never borrows the other payer's key. Student-funded reads only the
   student's row; instance-funded reads only the instance's. No key means the
   feature is off, not "try the other account".
2. Every request carries `cf-aig-no-wholesale: true`, so nothing falls through
   to Cloudflare-managed credits.
3. A student-funded call is never cached (`cf-aig-skip-cache: true`), and no
   call ever sets `cf-aig-cache-key`, so the gateway's default key keeps the
   provider auth header and the body in it.
4. Prompt and answer payloads are not logged unless an admin turns it on
   (`cf-aig-collect-log-payload: false` by default).

## Smoke test

Two steps, and only the second one needs anything from outside.

1. `npm --prefix ../worker run test:ai` covers the DeepSeek path with a recorded
   stream: the request that goes out, the headers that decide funding and
   caching, and the usage numbers that come back. No key, no network, no spend.
2. Once there is a live key: `DEEPSEEK_API_KEY=sk-... node scripts/smoke-deepseek.mjs`
   makes one real call, prints the usage DeepSeek reports, and exits non-zero if
   the key, the model id or `include_usage` is wrong.

A deployed worker is smoke-tested from inside the account, because it has no
public route:

```bash
curl -sS https://osler-cloud.<account>.workers.dev/v1/ai/status   # admin token
```

If `providerKey` reads `none` there, the admin screen's key field has not been
filled yet, and every call fails with `no_provider_key` rather than spending
Cloudflare credits. That is the intended failure.
