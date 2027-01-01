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
 *    waitUntil instead of fire-and-forget work the runtime may drop.
 */

import { decryptField, hmac } from "./core";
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

export interface WebhookDispatchEnv {
  DB: D1Database;
  JWT_SECRET?: string;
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
 *  safe to sign with. New rows are context-encrypted (`enc2:`); a legacy
 *  plaintext row keeps signing until re-created. An encrypted row whose
 *  key is absent, whose ciphertext does not decrypt in this context, or
 *  which decrypts to itself/blank yields null — the caller skips the
 *  hook rather than sending unsigned or signing with the ciphertext
 *  (decryptField returns its input for legacy shapes, so the equality
 *  check is load-bearing). */
async function hookSecret(env: WebhookDispatchEnv, stored: unknown): Promise<string | null> {
  if (typeof stored !== "string" || !stored.trim()) return null;
  if (!stored.startsWith("enc2:")) return stored;
  if (!env.JWT_SECRET) return null;
  const ciphertext = stored.slice(5);
  const decrypted = await decryptField(ciphertext, env.JWT_SECRET, "admin-webhook")
    .catch(() => null);
  if (!decrypted || !decrypted.trim() || decrypted === ciphertext) return null;
  return decrypted;
}

export async function dispatchWebhook(
  env: WebhookDispatchEnv,
  event: string,
  payload: Record<string, unknown>,
  opts: {
    fetchFn?: typeof fetch;
    nowMs?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<WebhookDispatchResult> {
  const result: WebhookDispatchResult = { delivered: 0, skipped: 0, failed: 0 };
  // An unregistered event name fires nothing, however it was spelled:
  // the registry is the contract between save-time and fire-time.
  if (!WEBHOOK_EVENT_NAMES.includes(event)) return result;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return result;
  const at = opts.nowMs ?? Date.now();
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
    "SELECT url, events, secret FROM webhooks WHERE enabled = 1 ORDER BY created_at ASC LIMIT ?",
  ).bind(MAX_ADMIN_WEBHOOKS).all<any>();

  for (const hook of hooks.results ?? []) {
    if (!webhookSubscribes(hook.events, event)) { result.skipped += 1; continue; }
    if (!validWebhookUrl(String(hook.url ?? "")).ok) { result.skipped += 1; continue; }
    const secret = await hookSecret(env, hook.secret);
    if (!secret) { result.skipped += 1; continue; }
    const timestamp = String(Math.floor(at / 1000));
    const signature = await hmac(`${timestamp}.${body}`, secret);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-osler-event": event,
      "x-osler-timestamp": timestamp,
      "x-osler-signature": `sha256=${signature}`,
    };
    let delivered = false;
    let attempted = false;
    for (let attempt = 0; attempt < WEBHOOK_ATTEMPTS && !delivered; attempt += 1) {
      if (attempt > 0) await sleep(1000 * 2 ** (attempt - 1));
      // Same per-host cap as plugin deliveries, shared window, spent
      // per attempt: retries must not hammer a receiver the cap
      // already refused.
      if (!webhookHostAllowed(new URL(String(hook.url)).hostname, Date.now())) break;
      attempted = true;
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
