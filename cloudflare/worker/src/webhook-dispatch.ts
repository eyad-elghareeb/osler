/**
 * Admin webhook dispatcher — deliberately NOT wired to any event.
 *
 * Eyad deferred activating admin webhooks (2026-12-31): hooks can be
 * registered through /v1/admin/webhooks, but nothing fires them yet.
 * This module exists so that the day a caller is added, it inherits a
 * fail-closed dispatcher instead of reviving the old one, which sent
 * unsigned when a secret was missing or undecryptable, fired for any
 * event name a caller invented, read an unbounded registry, retried
 * past the per-host cap, and had no fetch timeout. Do not add a call
 * site without Eyad's go-ahead; the guards below are the contract a
 * future caller gets:
 *
 *  - only registered event names fire (WEBHOOK_EVENT_NAMES);
 *  - a hook with no secret, a blank secret, or a secret that does not
 *    decrypt in the admin-webhook context is skipped — never sent
 *    unsigned, never signed with the ciphertext;
 *  - the stored URL is re-vetted at fire time and redirects are never
 *    followed, so a row stored before a rule existed cannot aim the
 *    Worker at a private address;
 *  - registry, payload, attempts and per-attempt time are all bounded,
 *    and every attempt (retries included) spends the shared per-host
 *    window;
 *  - deliveries are awaited, so a caller can hand the promise to
 *    waitUntil instead of fire-and-forget work the runtime may drop;
 *  - secrets read through the dedicated-key migration helpers
 *    (PLUGIN_FIELD_ENCRYPTION_KEY when set, JWT_SECRET before that):
 *    a row still under the legacy key — or legacy plaintext — is
 *    re-encrypted under the current write key on first dispatch,
 *    compare-and-swap on the exact stored value. An `enc2:` row that
 *    decrypts under neither key is skipped, never signed with its
 *    ciphertext (the detailed read reports it as "plaintext", which
 *    for an encrypted row means undecryptable, not legacy).
 */

import { decryptPluginFieldDetailed, encryptPluginField, hmac, pluginFieldKeyUsable } from "./core";
import {
  validWebhookUrl,
  webhookHostAllowed,
  webhookSubscribes,
  WEBHOOK_EVENT_NAMES,
} from "./webhook-url";

/** Registry bound, enforced at creation and again at dispatch. */
export const MAX_ADMIN_WEBHOOKS = 50;
/** One event payload, serialized. Webhooks announce; they do not dump. */
export const MAX_WEBHOOK_PAYLOAD_BYTES = 64_000;
const WEBHOOK_ATTEMPTS = 3;
const WEBHOOK_TIMEOUT_MS = 10_000;
/** Whole-dispatch wall clock. Sequential hooks x attempts x timeout
 *  was 50 x 3 x 10s of potential waitUntil work — the runtime kills
 *  that silently mid-registry, so later hooks never fired and the
 *  caller saw a promise that never settled. Past the deadline the
 *  remaining hooks are skipped (counted), never half-sent. */
export const MAX_WEBHOOK_DISPATCH_MS = 25_000;

export interface WebhookDispatchEnv {
  DB: D1Database;
  JWT_SECRET?: string;
  PLUGIN_FIELD_ENCRYPTION_KEY?: string;
}

export interface WebhookDispatchResult {
  /** Hooks that answered 2xx. */
  delivered: number;
  /** Enabled hooks not sent to (unsubscribed, invalid, unsigned, capped). */
  skipped: number;
  /** Hooks attempted that never answered 2xx. */
  failed: number;
}

/** The signing secret for a stored row, or null when there is nothing
 *  safe to sign with. New rows are context-encrypted (`enc2:`, under
 *  PLUGIN_FIELD_ENCRYPTION_KEY when set); a legacy plaintext row keeps
 *  signing and is flagged for re-encryption. An encrypted row whose
 *  keys are absent, whose ciphertext does not decrypt in this context
 *  under either key, or which decrypts to itself/blank yields null —
 *  the caller skips the hook rather than sending unsigned or signing
 *  with the ciphertext. */
async function hookSecret(
  env: WebhookDispatchEnv, stored: unknown,
): Promise<{ secret: string; needsUpgrade: boolean } | null> {
  if (typeof stored !== "string" || !stored.trim()) return null;
  // A malformed dedicated key is an operator error every other read
  // fails closed on; the plaintext shortcut below must not bypass
  // it and keep signing while the operator believes the split (or
  // the fix) landed.
  if (env.PLUGIN_FIELD_ENCRYPTION_KEY && !pluginFieldKeyUsable(env.PLUGIN_FIELD_ENCRYPTION_KEY)) return null;
  // The creation floor, re-decided at fire time: a legacy row saved
  // before it (or planted) with a short secret signs with a key a
  // captured signature brute-forces offline. Skipped, never signed.
  if (!stored.startsWith("enc2:")) {
    return stored.trim().length >= 16 ? { secret: stored, needsUpgrade: true } : null;
  }
  if (!env.JWT_SECRET && !env.PLUGIN_FIELD_ENCRYPTION_KEY) return null;
  const ciphertext = stored.slice(5);
  const read = await decryptPluginFieldDetailed(
    ciphertext,
    { JWT_SECRET: env.JWT_SECRET ?? "", PLUGIN_FIELD_ENCRYPTION_KEY: env.PLUGIN_FIELD_ENCRYPTION_KEY },
    "admin-webhook",
  ).catch(() => null);
  // "plaintext" here means the enc2 ciphertext decrypted under neither
  // key — undecryptable, not a legacy row. Signing with it would sign
  // with the ciphertext, so the hook is skipped.
  if (!read || read.key === "plaintext" || read.key === null) return null;
  if (!read.value || read.value.trim().length < 16 || read.value === ciphertext) return null;
  return { secret: read.value, needsUpgrade: read.needsUpgrade };
}

export async function dispatchWebhook(
  env: WebhookDispatchEnv,
  event: string,
  payload: Record<string, unknown>,
  opts: {
    fetchFn?: typeof fetch;
    nowMs?: number;
    /** Wall-clock reader for the deadline/signature (tests inject). */
    clock?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<WebhookDispatchResult> {
  const result: WebhookDispatchResult = { delivered: 0, skipped: 0, failed: 0 };
  // An unregistered event name fires nothing, however it was spelled:
  // the registry is the contract between save-time and fire-time.
  if (!WEBHOOK_EVENT_NAMES.includes(event)) return result;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return result;
  const clock = opts.clock ?? (opts.nowMs !== undefined ? () => opts.nowMs as number : Date.now);
  const at = opts.nowMs ?? clock();
  const deadline = clock() + MAX_WEBHOOK_DISPATCH_MS;
  let body: string;
  try {
    body = JSON.stringify({ event, payload, deliveredAt: at });
  } catch {
    return result;
  }
  if (new TextEncoder().encode(body).length > MAX_WEBHOOK_PAYLOAD_BYTES) return result;

  const fetchFn = opts.fetchFn ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  // Exact subscription, not `events LIKE '%<event>%'`: the substring
  // match fired hooks subscribed to "xuser.registered" /
  // "user.registered.extra" with every user.registered payload. The
  // registry is admin-sized and capped, so reading the enabled rows
  // and comparing whole event names costs nothing and cannot widen.
  const hooks = await env.DB.prepare(
    "SELECT id, url, events, secret FROM webhooks WHERE enabled = 1 ORDER BY created_at ASC LIMIT ?",
  ).bind(MAX_ADMIN_WEBHOOKS).all<any>();

  for (const hook of hooks.results ?? []) {
    if (clock() >= deadline) { result.skipped += 1; continue; }
    if (!webhookSubscribes(hook.events, event)) { result.skipped += 1; continue; }
    if (!validWebhookUrl(String(hook.url ?? "")).ok) { result.skipped += 1; continue; }
    const readSecret = await hookSecret(env, hook.secret);
    if (!readSecret) { result.skipped += 1; continue; }
    const secret = readSecret.secret;
    if (readSecret.needsUpgrade && hook.id && typeof hook.secret === "string") {
      // Staged key migration: re-encrypt this row under the current
      // write key, compare-and-swap on the exact stored value so a
      // concurrent edit is never clobbered. Best-effort — a failed
      // upgrade never blocks the dispatch it rode in on.
      try {
        await env.DB.prepare("UPDATE webhooks SET secret = ? WHERE id = ? AND secret = ?")
          .bind(
            `enc2:${await encryptPluginField(secret, {
              JWT_SECRET: env.JWT_SECRET ?? "",
              PLUGIN_FIELD_ENCRYPTION_KEY: env.PLUGIN_FIELD_ENCRYPTION_KEY,
            }, "admin-webhook")}`,
            hook.id, hook.secret,
          )
          .run();
      } catch { /* keep dispatching */ }
    }
    let delivered = false;
    let attempted = false;
    for (let attempt = 0; attempt < WEBHOOK_ATTEMPTS && !delivered; attempt += 1) {
      if (attempt > 0) await sleep(1000 * 2 ** (attempt - 1));
      if (clock() >= deadline) break;
      // Same per-host cap as plugin deliveries, shared window, spent
      // per attempt: retries must not hammer a receiver the cap
      // already refused.
      if (!webhookHostAllowed(new URL(String(hook.url)).hostname, clock())) break;
      attempted = true;
      // Signed at attempt time, not dispatch start: a receiver that
      // enforces a replay window would reject a retry signed minutes
      // earlier — and accepting stale signatures is the replay hole
      // the timestamp exists to close.
      const timestamp = String(Math.floor(clock() / 1000));
      const signature = await hmac(`${timestamp}.${body}`, secret);
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-osler-event": event,
        "x-osler-timestamp": timestamp,
        "x-osler-signature": `sha256=${signature}`,
      };
      try {
        // `redirect: "manual"` on purpose: the host was vetted when the
        // hook was SAVED and re-vetted above, and a followed redirect
        // would re-target the request after that check — a public host
        // can 302 to http://169.254.169.254/ or a self-hosted box's
        // loopback, exactly the address class the save-time check
        // refuses. A 3xx is a non-ok answer: retried, then given up on.
        const res = await fetchFn(String(hook.url), {
          method: "POST",
          headers,
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
        });
        delivered = res.ok;
        // The answer body is never read; cancel it so a receiver
        // streaming forever cannot hold the delivery open.
        await res.body?.cancel().catch(() => {});
      } catch {
        delivered = false;
      }
    }
    if (delivered) result.delivered += 1;
    else if (attempted) result.failed += 1;
    else result.skipped += 1;
  }
  return result;
}

/**
 * Re-encrypt legacy admin webhook rows at rest — plaintext rows and
 * rows still under JWT_SECRET — WITHOUT dispatching anything.
 *
 * The dispatcher above is deliberately unwired (Eyad deferred
 * activation), so its opportunistic upgrade never runs: a plaintext
 * signing secret would sit in D1 until the day dispatch is revived.
 * This sweep is the safe half of that revival: bounded to the
 * registry cap, compare-and-swap on the exact stored value, and a
 * row that cannot be read (undecryptable, short, malformed dedicated
 * key) is left exactly as stored. Cron calls it on the slow cadence;
 * it sends nothing and enables nothing.
 */
export async function migrateLegacyAdminWebhookSecrets(
  env: WebhookDispatchEnv,
): Promise<{ migrated: number; skipped: number }> {
  const result = { migrated: 0, skipped: 0 };
  if (env.PLUGIN_FIELD_ENCRYPTION_KEY && !pluginFieldKeyUsable(env.PLUGIN_FIELD_ENCRYPTION_KEY)) {
    return result;
  }
  if (!env.JWT_SECRET && !env.PLUGIN_FIELD_ENCRYPTION_KEY) return result;
  let hooks: { id?: unknown; secret?: unknown }[] = [];
  try {
    const rows = await env.DB.prepare(
      "SELECT id, secret FROM webhooks ORDER BY created_at ASC LIMIT ?",
    ).bind(MAX_ADMIN_WEBHOOKS).all<any>();
    hooks = rows.results ?? [];
  } catch {
    return result; // pre-webhooks database: nothing to migrate
  }
  for (const hook of hooks) {
    if (!hook.id || typeof hook.secret !== "string" || !hook.secret.trim()) {
      result.skipped += 1;
      continue;
    }
    const read = await hookSecret(env, hook.secret);
    if (!read) { result.skipped += 1; continue; }
    if (!read.needsUpgrade) continue;
    try {
      const updated = await env.DB.prepare(
        "UPDATE webhooks SET secret = ? WHERE id = ? AND secret = ?",
      ).bind(
        `enc2:${await encryptPluginField(read.secret, {
          JWT_SECRET: env.JWT_SECRET ?? "",
          PLUGIN_FIELD_ENCRYPTION_KEY: env.PLUGIN_FIELD_ENCRYPTION_KEY,
        }, "admin-webhook")}`,
        hook.id, hook.secret,
      ).run();
      if (Number((updated as any)?.meta?.changes ?? 0) > 0) result.migrated += 1;
      else result.skipped += 1;
    } catch {
      result.skipped += 1;
    }
  }
  return result;
}
