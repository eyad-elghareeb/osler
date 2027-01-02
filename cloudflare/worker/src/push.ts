/**
 * Web Push, Worker-side.
 *
 * Student events, by Eyad's decision (expanded 2026-12-30: anything
 * that can push, pushes): new content/exam published, announcements
 * (manual admin broadcast and cohort/semester), support-ticket
 * updates, content corrections (one per pack per day), and a
 * due-review reminder at a time the student chose (no default).
 * Staff additionally choose per-event admin alerts (ticket,
 * registration, login, semester request) in admin-push.ts, sent
 * immediately through sendPush below.
 *
 * The payload is the declarative shape ({web_push:8030, notification})
 * so iOS 18.4+ renders it with no service-worker code; older browsers
 * get the same payload through the root-scoped SW push handler. A push
 * is never silent: every send carries a title and body, because Apple
 * revokes a subscription whose push shows nothing.
 *
 * Keys: VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY are Worker secrets (the
 * private key never lives in the repo), VAPID_SUBJECT is a mailto: or
 * https: contact. Absent keys = push disabled, and every route says
 * so plainly instead of failing.
 *
 * Cron fan-out is gated on PUSH_CRON_ENABLED="true": manual test sends
 * first, and only once a push has landed on a real device does the
 * hourly cron start notifying everyone. The stale-event cleanup runs
 * whether or not the gate is open, so the queue cannot accumulate
 * during the manual-test phase and flood out when the gate opens —
 * on the 6h slow-sweep cadence while the gate is closed (its windows
 * are 48h and 30d; hourly it was 48 statements/day maintaining a queue
 * nothing drains), and before every fan-out once the gate is open, so
 * a stale event is never sent because its cleanup was not due.
 *
 * Fan-out is paginated and resumable (migration 0065): an event is
 * leased, not claimed-as-sent, subscriptions are read in id order a
 * page at a time, and the cursor is persisted after every page.
 * sent_at is stamped only when the last page finishes, so a run that
 * dies — or simply spends its per-run send budget — leaves the event
 * pending and the next hourly run resumes where it stopped instead
 * of silently dropping every recipient past the first page.
 */

import type { Env } from "./env";
import { now, parseBooleanFlag } from "./core";
import { billingSettings, isBillingConfigKnown, refreshWorkerPlan, workerOpBudget } from "./worker-plan";
import { hasPaidPacks, isPaidPack } from "./entitlements";
import { planLimits } from "./plan-limits";

export interface PushSubscriptionRow {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushPayload {
  title: string;
  body: string;
  navigate: string;
}

/** Structural slice the push helpers need, so exams.ts (which carries
 *  its own ExamEnv) can queue events without importing the full Env. */
export interface PushEnv {
  DB: D1Database;
  /** Config bindings the fan-out refreshes billing through (the cron
   *  passes the full Env; queue-only callers may omit them). */
  CONTENT?: R2Bucket;
  CONFIG_CACHE?: KVNamespace;
  ALLOWED_ORIGIN?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  PUSH_CRON_ENABLED?: string;
  /** Sends one cron run may spend before leaving the rest of the
   *  queue for the next run (the cursor makes that lossless).
   *  Defaults to 25 (free-plan safe); clamped to 0..1000. */
  PUSH_FANOUT_BUDGET_PER_RUN?: string;
  BULK_OP_BUDGET?: string | number;
}

export function pushConfigured(env: PushEnv): boolean {
  return Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY);
}

/** The fan-out gate: keys present AND the operator flipped the cron on.
 *  Exported so the hourly fallback can tell whether a fan-out could run
 *  at all before paying the marker read that guards it. */
export function pushCronGateOpen(env: PushEnv): boolean {
  return pushConfigured(env) && env.PUSH_CRON_ENABLED === "true";
}

export interface PushConfigState {
  subscriptions: number;
  preferences: {
    contentEnabled: boolean;
    reviewEnabled: boolean;
    reminderTime: string | null;
    timezone: string | null;
  } | null;
}

/**
 * The student's push state for GET /v1/push/config: preferences and the
 * subscribed-device count in ONE statement (they were two sequential
 * reads). A database missing one of the tables (pre-push migration)
 * falls back to the two reads, each answering its own empty value, so
 * a half-migrated instance keeps the half it has.
 */
export async function readPushConfigState(db: D1Database, userId: string): Promise<PushConfigState> {
  try {
    const row = await db.prepare(
      `SELECT p.content_enabled, p.review_enabled, p.reminder_time, p.timezone,
              (p.user_id IS NOT NULL) AS has_prefs,
              (SELECT COUNT(*) FROM push_subscriptions WHERE user_id = ?) AS subscriptions
         FROM (SELECT 1 AS one) LEFT JOIN push_preferences p ON p.user_id = ?`,
    ).bind(userId, userId).first<any>();
    return {
      subscriptions: Number(row?.subscriptions ?? 0),
      preferences: row?.has_prefs
        ? {
            contentEnabled: !!row.content_enabled,
            reviewEnabled: !!row.review_enabled,
            reminderTime: row.reminder_time ?? null,
            timezone: row.timezone ?? null,
          }
        : null,
    };
  } catch {
    const prefs = await db.prepare("SELECT content_enabled, review_enabled, reminder_time, timezone FROM push_preferences WHERE user_id = ?").bind(userId).first<any>().catch(() => null);
    const subs = await db.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?").bind(userId).first<any>().catch(() => null);
    return {
      subscriptions: Number(subs?.n ?? 0),
      preferences: prefs
        ? {
            contentEnabled: !!prefs.content_enabled,
            reviewEnabled: !!prefs.review_enabled,
            reminderTime: prefs.reminder_time ?? null,
            timezone: prefs.timezone ?? null,
          }
        : null,
    };
  }
}

/**
 * The test-send state for POST /v1/push/test: the student's devices
 * and their stored language in ONE statement (they were two
 * sequential reads). No device answers no rows, so the language is
 * null then — the copy is only ever sent to a device in the list, so
 * nothing observable changes. A database missing the preferences
 * table (or its language column) falls back to the two reads, each
 * answering its own half, as before.
 */
export async function readPushTestState(
  db: D1Database,
  userId: string,
): Promise<{ subscriptions: PushSubscriptionRow[]; language: string | null }> {
  try {
    const rows = await db.prepare(
      `SELECT s.id, s.user_id, s.endpoint, s.p256dh, s.auth, p.language
         FROM push_subscriptions s
         LEFT JOIN push_preferences p ON p.user_id = s.user_id
        WHERE s.user_id = ? LIMIT 10`,
    ).bind(userId).all<PushSubscriptionRow & { language: string | null }>();
    const results = rows.results ?? [];
    return {
      subscriptions: results.map(({ language: _language, ...row }) => row),
      language: results[0]?.language ?? null,
    };
  } catch {
    const subs = await db.prepare("SELECT id, user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ? LIMIT 10").bind(userId).all<PushSubscriptionRow>();
    const prefs = await db.prepare("SELECT language FROM push_preferences WHERE user_id = ?").bind(userId).first<{ language: string | null }>().catch(() => null);
    return { subscriptions: subs.results ?? [], language: prefs?.language ?? null };
  }
}

export interface PushPreferenceUpdate {
  userId: string;
  contentEnabled: 0 | 1 | null;
  reviewEnabled: 0 | 1 | null;
  reminderTime: string | null;
  hasReminder: boolean;
  timezone: string | null;
  dueCount: number | null;
  language: string | null;
  stamp: number;
  /**
   * The due-count-only report: write only for a student with a
   * subscribed device. The probe and the upsert were two sequential
   * statements on a report every deck-open sends; the EXISTS guard
   * folds them into the upsert itself (2 -> 1), and a student with
   * no device still writes nothing.
   */
  requireSubscription: boolean;
}

/**
 * Partial preference update: a null field keeps the stored value
 * (the due-count report sends only {dueCount} and must never reset
 * the student's choices — bind raw NULLs and guard on the bound
 * params, not on excluded.* which COALESCE in the VALUES would make
 * non-null).
 */
export async function upsertPushPreferences(db: D1Database, update: PushPreferenceUpdate): Promise<void> {
  const values = "?, COALESCE(?, 1), COALESCE(?, 0), ?, ?, COALESCE(?, 0), ?, ?, ?";
  const statement = (guarded: boolean) =>
    db.prepare(
      `INSERT INTO push_preferences (user_id, content_enabled, review_enabled, reminder_time, timezone, due_count, due_reported_at, language, updated_at)
       ${guarded ? `SELECT ${values} WHERE EXISTS (SELECT 1 FROM push_subscriptions WHERE user_id = ?)` : `VALUES (${values})`}
       ON CONFLICT(user_id) DO UPDATE SET
         content_enabled = COALESCE(?, push_preferences.content_enabled),
         review_enabled = COALESCE(?, push_preferences.review_enabled),
         reminder_time = CASE WHEN ? THEN excluded.reminder_time ELSE push_preferences.reminder_time END,
         timezone = COALESCE(excluded.timezone, push_preferences.timezone),
         due_count = COALESCE(?, push_preferences.due_count),
         due_reported_at = CASE WHEN ? IS NULL THEN push_preferences.due_reported_at ELSE excluded.due_reported_at END,
         language = COALESCE(excluded.language, push_preferences.language),
         updated_at = excluded.updated_at`,
    ).bind(
      update.userId, update.contentEnabled, update.reviewEnabled, update.reminderTime,
      update.timezone, update.dueCount, update.dueCount === null ? null : update.stamp,
      update.language, update.stamp,
      ...(guarded ? [update.userId] : []),
      update.contentEnabled, update.reviewEnabled, update.hasReminder ? 1 : 0,
      update.dueCount, update.dueCount,
    );
  if (!update.requireSubscription) {
    await statement(false).run();
    return;
  }
  try {
    await statement(true).run();
  } catch {
    // The old two-step answers, kept for a half-migrated database:
    // a probe that cannot answer (no subscriptions table) wrote
    // nothing and answered ok; a probe that finds a device still
    // owes the upsert, and its failure is the caller's to see.
    const sub = await db.prepare("SELECT 1 AS n FROM push_subscriptions WHERE user_id = ? LIMIT 1").bind(update.userId).first<any>().catch(() => null);
    if (!sub) return;
    await statement(false).run();
  }
}

/**
 * The two preference flags off the wire, as stored 0/1 (null = absent,
 * keep the stored value — partial updates are the contract). A present
 * flag that is not a real boolean refuses: contentEnabled used to read
 * `=== false ? 0 : 1` and reviewEnabled by truthiness, so "false"/0/null
 * turned content notifications on and "false" turned review reminders
 * on, answering ok to a student who spelled "off" wrong. Enabling
 * reviews while naming an empty time still stores off (the cron needs a
 * time); enabling without naming one keeps the stored time.
 */
export function parsePushPreferenceFlags(
  body: Record<string, unknown>,
  reminderTime: string | null,
  hasReminder: boolean,
): { ok: true; contentEnabled: 0 | 1 | null; reviewEnabled: 0 | 1 | null } | { ok: false; field: string } {
  const content = body.contentEnabled === undefined ? null : parseBooleanFlag(body.contentEnabled, false);
  if (content === null && body.contentEnabled !== undefined) return { ok: false, field: "contentEnabled" };
  const review = body.reviewEnabled === undefined ? null : parseBooleanFlag(body.reviewEnabled, false);
  if (review === null && body.reviewEnabled !== undefined) return { ok: false, field: "reviewEnabled" };
  return {
    ok: true,
    contentEnabled: content === null ? null : content ? 1 : 0,
    reviewEnabled: review === null ? null : review && (reminderTime || !hasReminder) ? 1 : 0,
  };
}

/** Push services a subscription endpoint may point at. Anything else
 *  is refused at subscribe time, so the Worker can never be aimed at
 *  an arbitrary URL (SSRF) by a crafted subscription. */
const PUSH_HOSTS = [
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "web.push.apple.com",
];
export function isPushEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    // No credentials and no non-default port: a real push endpoint is
    // https://<push-host>/<capability-path>, and anything else is a
    // crafted subscription aiming the Worker at a service the push
    // host happens to run on another port.
    if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
    return (
      PUSH_HOSTS.includes(url.hostname) ||
      url.hostname.endsWith(".notify.windows.com") ||
      url.hostname.endsWith(".push.apple.com")
    );
  } catch {
    return false;
  }
}

/** Canonical spelling of a subscription endpoint, or null when the
 *  endpoint is not an allowlisted push service. The reassignment proof
 *  is keyed on this string (the UNIQUE endpoint column), so every
 *  spelling of the same subscription must collapse to one row: a
 *  fragment (never sent to the push service), an upper-case host, an
 *  explicit :443, dot segments, and percent-encoded characters all
 *  name the same device, and keying the proof on the raw string let
 *  a stranger register the victim's device under their own account
 *  with their own keys by respelling it. That includes the reserved
 *  pchars a real token carries literally — an FCM token's colon
 *  respelled %3A was a second row the proof never gated — so every
 *  escape whose character may stand literal in a path segment
 *  decodes to that character. Encoded separators (%2F, %5C, %3F,
 *  %23, %25) are refused instead: no real token carries one, and a
 *  push service that decodes it before routing would deliver to
 *  the victim's device under an ungated row. Duplicate slashes
 *  collapse, and the trailing slash is decided by the query: a
 *  Windows channel URI is minted /w/?token=… and every other real
 *  endpoint has neither query nor trailing slash, so dropping or
 *  adding the slash respells the same device either way. The query string
 *  stays — a Windows channel URI carries its token there — with
 *  each name/value decoded and re-encoded once, so %2f, %2F and a
 *  literal slash in the token are one spelling, while a literal +
 *  (data, not a space) never merges with %20. Spellings browsers
 *  actually mint stay byte-identical, so rows stored before this
 *  normalisation still match their device. */
export function canonicalPushEndpoint(endpoint: string): string | null {
  if (!isPushEndpoint(endpoint)) return null;
  const url = new URL(endpoint);
  if (/%(?:2f|5c|3f|23|25)/i.test(url.pathname)) return null;
  const path = url.pathname
    .replace(/%([0-9A-Fa-f]{2})/g, (_match, hex: string) => {
      const ch = String.fromCharCode(parseInt(hex, 16));
      return /[A-Za-z0-9\-._~!$&'()*+,;=:@]/.test(ch) ? ch : `%${hex.toUpperCase()}`;
    })
    .replace(/\/{2,}/g, "/");
  const slashed = url.search.length > 1
    ? (path.endsWith("/") ? path : `${path}/`)
    : path.replace(/(.)\/$/, "$1");
  let query = "";
  if (url.search.length > 1) {
    const parts: string[] = [];
    for (const pair of url.search.slice(1).split("&")) {
      const eq = pair.indexOf("=");
      const name = eq < 0 ? pair : pair.slice(0, eq);
      const value = eq < 0 ? null : pair.slice(eq + 1);
      try {
        parts.push(
          encodeURIComponent(decodeURIComponent(name)) +
            (value === null ? "" : `=${encodeURIComponent(decodeURIComponent(value))}`),
        );
      } catch {
        return null;
      }
    }
    query = `?${parts.join("&")}`;
  }
  return url.origin + slashed + query;
}

/** Canonical spelling of a subscription key: unpadded base64url, the
 *  form the browser mints. The proof compares key strings in SQL, so
 *  the same key bytes must compare equal in every spelling — padded
 *  standard base64, and a final character whose spare trailing bits
 *  are non-zero (a 65-byte p256dh has 2, a 16-byte auth secret 4;
 *  respelling them decoded to the same key but compared unequal,
 *  minting a duplicate row beside the victim's instead of taking
 *  the proof-gated reassignment). Decoding and re-encoding the
 *  bytes is the one spelling all of them collapse to. A key with
 *  characters outside either alphabet, or a length no byte string
 *  encodes to, is refused rather than stored as a subscription
 *  that can never decrypt. */
export function canonicalPushKey(value: string): string | null {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return null;
  const unpadded = value.replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_");
  if (unpadded.length % 4 === 1) return null;
  try {
    return bytesToB64url(b64urlToBytes(unpadded));
  } catch {
    return null;
  }
}

/**
 * Delete an account's push subscriptions when its devices are signed
 * out. A subscription outlives the session that created it, so a
 * sign-out that left the row behind kept delivering the account's
 * notification titles and due counts to a device that no longer
 * holds a session — the lock-screen leak logout already closes for
 * one device, left open by every wider sign-out. `keepEndpoint`
 * names the calling device's own endpoint (canonicalised like the
 * subscribe proof) when that device stays signed in; absent deletes
 * them all. Best-effort: an instance without the push table holds
 * no subscriptions to delete, and a failed delete must not fail
 * the sign-out itself.
 */
export async function deletePushSubscriptions(
  db: D1Database,
  userId: string,
  keepEndpoint?: unknown,
): Promise<void> {
  const keep = typeof keepEndpoint === "string" && keepEndpoint && keepEndpoint.length <= 1024
    ? (canonicalPushEndpoint(keepEndpoint) ?? keepEndpoint)
    : null;
  if (keep) {
    await db.prepare("DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint != ?")
      .bind(userId, keep).run().catch(() => {});
  } else if (keepEndpoint === undefined) {
    await db.prepare("DELETE FROM push_subscriptions WHERE user_id = ?")
      .bind(userId).run().catch(() => {});
  }
  // A present-but-unusable keep endpoint (old client, blocked service
  // worker) deletes nothing: guessing would kill the calling
  // device's own notifications along with the others'.
}

/** A navigate target is a same-app path, never an open redirect. */
export function safeNavigate(path: string): string {
  return /^\/[a-zA-Z0-9\-._~!$&'()*+,;=:@%/?#[\]]*$/.test(path) && !path.startsWith("//")
    ? path
    : "/";
}

function b64urlToBytes(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}
function bytesToB64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function vapidJwt(env: PushEnv, endpoint: string): Promise<string> {
  const audience = new URL(endpoint).origin;
  const header = bytesToB64url(new TextEncoder().encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = bytesToB64url(
    new TextEncoder().encode(
      JSON.stringify({
        aud: audience,
        exp: Math.floor(Date.now() / 1000) + 12 * 3600,
        sub: env.VAPID_SUBJECT || "mailto:admin@example.com",
      }),
    ),
  );
  const publicKey = b64urlToBytes(env.VAPID_PUBLIC_KEY!);
  const key = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      x: bytesToB64url(publicKey.slice(1, 33)),
      y: bytesToB64url(publicKey.slice(33, 65)),
      d: env.VAPID_PRIVATE_KEY!,
    },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(`${header}.${claims}`),
  );
  return `${header}.${claims}.${bytesToB64url(new Uint8Array(signature))}`;
}

/** RFC 8291 aes128gcm encryption of the payload for one subscription. */
async function encryptPayload(sub: PushSubscriptionRow, plaintext: string): Promise<Uint8Array> {
  const uaPublic = b64urlToBytes(sub.p256dh);
  const authSecret = b64urlToBytes(sub.auth);
  const ephemeral = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  const uaKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: bytesToB64url(uaPublic.slice(1, 33)), y: bytesToB64url(uaPublic.slice(33, 65)) },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey } as SubtleCryptoDeriveKeyAlgorithm, ephemeral.privateKey, 256),
  );
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey) as ArrayBuffer);
  const encoder = new TextEncoder();
  const hkdf = async (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number) => {
    const base = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
    return new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource },
        base,
        length * 8,
      ),
    );
  };
  const keyInfo = new Uint8Array([...encoder.encode("WebPush: info\0"), ...uaPublic, ...asPublic]);
  const ikm = await hkdf(authSecret, shared, keyInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);
  const aesKey = await crypto.subtle.importKey("raw", cek as BufferSource, "AES-GCM", false, ["encrypt"]);
  const padded = new Uint8Array([...encoder.encode(plaintext), 2]);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce as BufferSource }, aesKey, padded as BufferSource),
  );
  const recordSize = new Uint8Array(4);
  new DataView(recordSize.buffer).setUint32(0, 4096);
  return new Uint8Array([...salt, ...recordSize, asPublic.length, ...asPublic, ...ciphertext]);
}

export type SendResult = "sent" | "gone" | "failed" | "retry";

/** Send one notification to one subscription. 404/410 mean the
 *  subscription is dead; the caller deletes the row. "retry" is a
 *  transient failure (push service 429/5xx, or the fetch itself
 *  threw — which is also what the Workers subrequest cap looks
 *  like): the fan-out stops at that subscription and resumes from
 *  it next run. "failed" is permanent for this subscription
 *  (unusable keys/endpoint, other 4xx) and the fan-out moves past
 *  it, so one broken row cannot block everyone behind it. */
export async function sendPush(
  env: PushEnv,
  sub: PushSubscriptionRow,
  payload: PushPayload,
  fetchFn: typeof fetch = fetch,
): Promise<SendResult> {
  if (!pushConfigured(env) || !isPushEndpoint(sub.endpoint)) return "failed";
  const body = JSON.stringify({
    web_push: 8030,
    notification: { title: payload.title, body: payload.body, navigate: safeNavigate(payload.navigate) },
  });
  let jwt: string;
  let encrypted: Uint8Array;
  try {
    [jwt, encrypted] = await Promise.all([vapidJwt(env, sub.endpoint), encryptPayload(sub, body)]);
  } catch {
    // Unusable subscription keys (or a malformed VAPID key): this
    // subscription can never be sent to, so move past it. A bad
    // VAPID key surfaces on the manual test send, not here.
    return "failed";
  }
  try {
    const response = await fetchFn(sub.endpoint, {
      method: "POST",
      // Never follow a redirect off the allowlisted push host: the
      // VAPID authorization must not travel to wherever a crafted
      // endpoint path bounces, and a 3xx is simply a failed send.
      redirect: "manual",
      // Bound the attempt like the outbound dispatcher and every email
      // provider bound theirs: one hung push endpoint otherwise held
      // the fan-out page (and the admin/test send) open indefinitely,
      // stalling every recipient behind it in the page. A timeout
      // throws into the retry path below, so the cursor resumes here.
      signal: AbortSignal.timeout(10_000),
      headers: {
        authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`,
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: "86400",
        urgency: "normal",
      },
      body: encrypted as BodyInit,
    });
    if (response.status === 404 || response.status === 410) return "gone";
    if (response.ok) return "sent";
    // 401/403 here mean the VAPID credentials were refused — a
    // configuration problem the admin can fix, not a dead
    // subscription — so they retry like a 5xx instead of burning
    // every recipient the run touches.
    return response.status === 429 || response.status >= 500 || response.status === 401 || response.status === 403
      ? "retry"
      : "failed";
  } catch {
    return "retry";
  }
}

/** Fan one payload out to a set of subscriptions, deleting the dead.
 *  Used for the manual test send (one student's own devices); the
 *  cron fan-out below pages through the queue instead. A transient
 *  failure counts as failed here — there is no queue to resume. */
export async function fanOut(
  env: PushEnv,
  subs: PushSubscriptionRow[],
  payload: PushPayload,
): Promise<{ sent: number; gone: number; failed: number }> {
  const counts = { sent: 0, gone: 0, failed: 0 };
  for (const sub of subs) {
    const result = await sendPush(env, sub, payload);
    counts[result === "retry" ? "failed" : result] += 1;
    if (result === "gone") {
      await env.DB.prepare("DELETE FROM push_subscriptions WHERE id = ?").bind(sub.id).run().catch(() => {});
    }
  }
  return counts;
}

/** Queue a content/exam-published event for the hourly fan-out.
 *  Deduplicated by key; a re-publish of the same object within the
 *  same day does not notify twice. Best-effort: publishing must never
 *  fail because notifications did.
 *
 *  The event carries its (cohort, semester) slice (migration 0076):
 *  a semester-stamped pack announces to that semester only, a
 *  batch-wide pack (semester NULL) to the whole batch. On a
 *  pre-0076 database a batch-wide event still queues in the old
 *  shape, but a semester event queues nothing — falling back to a
 *  cohort-only row would fan it out to sibling semesters. */
/**
 * Stored as the body of a content/content-edit event whose pack must
 * not be named to the cohort: pushCopy turns it into a generic
 * localized sentence at fan-out. A paid pack's title and uid are the
 * pack's contents in miniature (the manifest filter drops them for
 * unentitled readers for the same reason), and a cohort-wide push
 * reaches every student in the batch, entitled or not — so a paid
 * pack announces generically, with no title and no uid navigate.
 * Unknown billing, and a caller that cannot name the pack while the
 * instance sells anything, genericize too: neither can prove the
 * pack is free.
 */
export const GENERIC_PACK_DETAIL = "osler:generic-pack-update";

function packMustStayGeneric(packId: string | null | undefined, cohortId: string | null | undefined): boolean {
  if (!isBillingConfigKnown()) return true;
  const billing = billingSettings();
  if (!packId) return hasPaidPacks(billing);
  return isPaidPack(billing, packId, cohortId);
}

/**
 * A named pack's queued detail carries its pack id beside the title
 * (JSON in body, the announcement precedent — no schema change). The
 * queue-time verdict is not the last word: fan-out is hourly, and a
 * pack that was free when queued can be made paid before the event
 * sends. Without the id on the row the fan-out could not re-decide,
 * and the queued title (plus the uid navigate on a correction) would
 * name a now-paid pack to the whole cohort. The id is admin-side
 * queue data only; recipients see the resolved copy, never this JSON.
 */
function encodePackDetail(detail: string, packId: string | null | undefined): string {
  return JSON.stringify({ packId: packId ?? null, detail });
}

function parsePackDetail(body: string): { packId: string | null; detail: string } | null {
  try {
    const parsed = JSON.parse(body) as { packId?: unknown; detail?: unknown };
    if (!parsed || typeof parsed !== "object" || typeof parsed.detail !== "string") return null;
    return {
      packId: typeof parsed.packId === "string" && parsed.packId ? parsed.packId : null,
      detail: parsed.detail,
    };
  } catch {
    return null;
  }
}

/**
 * The fan-out verdict for one queued content/content-edit event,
 * re-decided against billing as it stands NOW (the cron refreshes the
 * plan before runPushCron). A pack made paid — or billing turned
 * unknown, or a legacy row that cannot name its pack while the
 * instance sells anything — genericizes: sentinel body, home
 * navigate, no title and no uid. A provably-free pack keeps its
 * title and deep link. Other kinds pass through untouched.
 */
export function fanoutPackEvent(event: {
  kind: string; body: string; navigate: string; cohort_id?: string | null;
}): { body: string; navigate: string; generic: boolean } {
  if (event.kind !== "content" && event.kind !== "content-edit") {
    return { body: event.body, navigate: event.navigate, generic: false };
  }
  if (event.body === GENERIC_PACK_DETAIL) {
    return { body: GENERIC_PACK_DETAIL, navigate: "/", generic: true };
  }
  const parsed = parsePackDetail(event.body);
  const detail = parsed?.detail ?? event.body;
  // A row with no cohort slice cannot prove which cohort's paid list
  // applies, so a pack sold in ANY cohort genericizes for it.
  const paidSomewhere = !event.cohort_id && parsed?.packId && isBillingConfigKnown()
    && Object.keys(billingSettings().cohortPaidPacks ?? {})
      .some((cohort) => isPaidPack(billingSettings(), parsed.packId, cohort));
  if (paidSomewhere || packMustStayGeneric(parsed?.packId ?? null, event.cohort_id)) {
    return { body: GENERIC_PACK_DETAIL, navigate: "/", generic: true };
  }
  return { body: detail, navigate: event.navigate, generic: false };
}

export async function queueContentPublished(
  env: PushEnv,
  event: { objectId: string; title: string; packId?: string | null; cohortId?: string | null; semesterId?: string | null },
): Promise<void> {
  if (!pushConfigured(env)) return;
  const day = new Date(now()).toISOString().slice(0, 10);
  const semesterId = event.semesterId?.trim() || null;
  const generic = packMustStayGeneric(event.packId, event.cohortId);
  const binds = [
    `content:${event.objectId}:${day}`, "New content published",
    generic ? GENERIC_PACK_DETAIL : encodePackDetail(event.title.slice(0, 160), event.packId), event.cohortId ?? null,
  ];
  const queued = await env.DB.prepare(
    "INSERT OR IGNORE INTO push_events (event_key, kind, title, body, navigate, cohort_id, semester_id, created_at) VALUES (?, 'content', ?, ?, '/', ?, ?, ?)",
  ).bind(...binds, semesterId, now()).run().catch(() => null);
  if (!queued && semesterId === null) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO push_events (event_key, kind, title, body, navigate, cohort_id, created_at) VALUES (?, 'content', ?, ?, '/', ?, ?)",
    ).bind(...binds, now()).run().catch(() => {});
  }
}

/** Queue a new-exam event. Exams are created already "active" (there is
 *  no publish step for the exam row, and exam packs are refused by the
 *  content publish routes), so creation is the publish moment. An exam
 *  scheduled to open later carries its open instant as created_at and
 *  the fan-out only picks up events whose created_at has arrived, so
 *  students are told when it opens, not when the admin scheduled it.
 *  Deduplicated by exam id: one announcement per exam, ever. */
export async function queueExamPublished(
  env: PushEnv,
  event: { examId: string; title: string; cohortId?: string | null; semesterId?: string | null; availableFrom?: number | null },
): Promise<void> {
  if (!pushConfigured(env)) return;
  const at = Math.max(now(), Number(event.availableFrom) || 0);
  const semesterId = event.semesterId?.trim() || null;
  const binds = [
    `exam:${event.examId}`,
    "New exam published",
    event.title.slice(0, 160),
    `/qbank/?tab=exams&exam=${encodeURIComponent(event.examId)}`,
    event.cohortId ?? null,
  ];
  const queued = await env.DB.prepare(
    "INSERT OR IGNORE INTO push_events (event_key, kind, title, body, navigate, cohort_id, semester_id, created_at) VALUES (?, 'exam', ?, ?, ?, ?, ?, ?)",
  ).bind(...binds, semesterId, at).run().catch(() => null);
  // Pre-0076 database: a batch-wide announcement still queues in the
  // old shape; a semester one must not fall back to a cohort-wide row.
  if (!queued && semesterId === null) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO push_events (event_key, kind, title, body, navigate, cohort_id, created_at) VALUES (?, 'exam', ?, ?, ?, ?, ?)",
    ).bind(...binds, at).run().catch(() => {});
  }
}

/** Keep a not-yet-sent exam announcement in step with admin edits
 *  (title, cohort, semester, open instant). A sent event is history
 *  and is never rewritten; a missing event (push was unconfigured at
 *  creation) is queued fresh so configuring VAPID before the exam
 *  opens still announces it. */
export async function syncExamPublished(
  env: PushEnv,
  event: { examId: string; title: string; cohortId?: string | null; semesterId?: string | null; availableFrom?: number | null },
): Promise<void> {
  if (!pushConfigured(env)) return;
  const opensAt = Number(event.availableFrom) || 0;
  const stamp = now();
  // A future open instant defers created_at to it. An exam brought
  // forward to already-open must not keep its old future stamp, or
  // the fan-out (created_at <= now) would announce it only at the
  // original open instant, possibly after it closes — so a pending
  // future-dated event whose exam is now open becomes due now.
  // Preserving the original stamp otherwise keeps the fan-out's
  // 48h stale-drop honest: editing an old exam while the cron gate
  // is off must not revive its announcement as fresh.
  const semesterId = event.semesterId?.trim() || null;
  const updated = await env.DB.prepare(
    "UPDATE push_events SET body = ?, cohort_id = ?, semester_id = ?, created_at = CASE WHEN ? > ? THEN ? WHEN created_at > ? THEN ? ELSE created_at END WHERE event_key = ? AND sent_at IS NULL AND claimed_at IS NULL",
  ).bind(event.title.slice(0, 160), event.cohortId ?? null, semesterId, opensAt, stamp, opensAt, stamp, stamp, `exam:${event.examId}`).run().catch(async (error) => {
    if (!/no such column:[^\n]*semester_id/i.test(error instanceof Error ? error.message : String(error))) return null;
    // Pre-0076: only a batch-wide sync may use the old shape. A
    // semester sync cannot narrow a pending cohort-wide row, so it
    // tombstones it instead of leaving the sibling leak queued;
    // the fresh queue below then fail-closes the same way.
    if (semesterId !== null) {
      await dropExamPublished(env, event.examId);
      return null;
    }
    return env.DB.prepare(
      "UPDATE push_events SET body = ?, cohort_id = ?, created_at = CASE WHEN ? > ? THEN ? WHEN created_at > ? THEN ? ELSE created_at END WHERE event_key = ? AND sent_at IS NULL AND claimed_at IS NULL",
    ).bind(event.title.slice(0, 160), event.cohortId ?? null, opensAt, stamp, opensAt, stamp, stamp, `exam:${event.examId}`).run().catch(() => null);
  });
  if (!updated || Number((updated as any).meta?.changes ?? 0) === 0) {
    // No pending row: either already sent (queueExamPublished's
    // INSERT OR IGNORE then no-ops on the surviving key) or never
    // queued. Only queue when the exam has not opened yet or opened
    // within the fan-out's 48h freshness window, so editing an old
    // exam never announces it as new.
    if (opensAt > now() - 48 * 3600 * 1000) await queueExamPublished(env, event);
  }
}

/** Drop a not-yet-finished exam announcement (exam
 *  closed/converted/deleted, before or during the fan-out). A
 *  tombstone, not a DELETE: deleting the row let a later PATCH sync
 *  re-queue a closed exam as newly published, and the old
 *  claimed_at IS NULL guard made the drop a no-op while a fan-out
 *  lease was active, so the remaining pages still announced a gone
 *  exam. Stamping sent_at and clearing the lease stops the
 *  in-flight run at its next per-page re-check and keeps the key
 *  occupied, so sync's INSERT OR IGNORE cannot revive it; the
 *  30-day sent-row cleanup removes the tombstone like any sent row.
 *  No pushConfigured gate: dropping needs no VAPID keys, and a
 *  close that lands while keys are absent must still cancel it. */
export async function dropExamPublished(env: PushEnv, examId: string): Promise<void> {
  await dropExamsPublished(env, [examId]);
}

/** The same drop for a batch of exams (the window sweep closing
 *  several at once): one statement per 90 ids — the IN() chunk the
 *  rest of the worker uses, safely under D1's bind limit — instead
 *  of one statement per exam. An empty batch sends nothing, so an
 *  idle sweep stays at zero push statements. */
export async function dropExamsPublished(env: PushEnv, examIds: string[]): Promise<void> {
  for (let i = 0; i < examIds.length; i += 90) {
    const chunk = examIds.slice(i, i + 90);
    await env.DB.prepare(
      `UPDATE push_events SET sent_at = ?, claimed_at = NULL, claim_token = NULL WHERE sent_at IS NULL AND event_key IN (${chunk.map(() => "?").join(",")})`,
    ).bind(now(), ...chunk.map((id) => `exam:${id}`)).run().catch(() => {});
  }
}

export function pushCopy(language: string | null | undefined, kind: "content" | "exam" | "review" | "test" | "ticket" | "content-edit", detail: string): { title: string; body: string } {
  if (detail === GENERIC_PACK_DETAIL) {
    if (language === "ar") {
      return kind === "content-edit"
        ? { title: "محتوى اتحدّث", body: "فيه تحديثات جديدة على المحتوى." }
        : { title: "محتوى جديد اتنشر", body: "فيه محتوى جديد متاح دلوقتي." };
    }
    return kind === "content-edit"
      ? { title: "Content updated", body: "Some content was updated." }
      : { title: "New content published", body: "New content is now available." };
  }
  if (language === "ar") {
    if (kind === "content") return { title: "محتوى جديد اتنشر", body: detail };
    if (kind === "exam") return { title: "امتحان جديد اتنشر", body: detail };
    if (kind === "review") return { title: "مراجعات مستحقة", body: `${detail} كارت مستني مراجعة.` };
    if (kind === "ticket") return { title: "الدعم رد عليك", body: detail };
    if (kind === "content-edit") return { title: "محتوى اتحدّث", body: detail };
    return { title: "إشعارات Osler شغالة", body: "ده إشعار تجريبي. المحتوى الجديد وتذكير المراجعة هيوصلوا هنا." };
  }
  if (kind === "content") return { title: "New content published", body: detail };
  if (kind === "exam") return { title: "New exam published", body: detail };
  if (kind === "review") return { title: "Reviews due", body: `${detail} cards are waiting for review.` };
  if (kind === "ticket") return { title: "Support replied", body: detail };
  if (kind === "content-edit") return { title: "Content updated", body: detail };
  return { title: "Osler notifications are on", body: "This is a test notification. New content and review reminders will arrive here." };
}

/** Subscriptions read per page. The cursor is persisted after each
 *  page, so a crash mid-page re-sends at most one page (at-least-once
 *  within the page, exactly-once across pages). */
const FANOUT_PAGE = 50;
/** How long a fan-out lease lasts without a heartbeat. Pages renew
 *  it; a crashed run's event becomes claimable again after this. */
const FANOUT_LEASE_MS = 15 * 60 * 1000;
/** Consecutive transient failures at the same subscription before
 *  the fan-out skips it: a push service outage retries hourly, but
 *  one subscription that always 500s must not block the queue. */
const FANOUT_MAX_ATTEMPTS = 24;
/** Preference rows read per page when scanning for due reminders. */
const REMINDER_SCAN_PAGE = 500;

/** Sends per run AND the subrequest ceiling for the whole run. The send
 *  budget alone undercounted: 25 single-recipient reminders cost ~129
 *  subrequests (claim+page+send+save+done each) against a ~50 free wall.
 *  The ceiling comes from the plan (40 free / 900 paid), never from the
 *  send count — raising sends on free must not raise the wall. */
function fanoutBudget(env: PushEnv): { sends: number; ceiling: number } {
  let sends = 25;
  if (env.PUSH_FANOUT_BUDGET_PER_RUN !== undefined && env.PUSH_FANOUT_BUDGET_PER_RUN !== "") {
    const parsed = Number(env.PUSH_FANOUT_BUDGET_PER_RUN);
    if (Number.isFinite(parsed)) sends = Math.max(0, Math.min(1000, Math.floor(parsed)));
  }
  return { sends, ceiling: workerOpBudget(env) };
}


/** Queue one push event in the shared fan-out shape. Semester-sliced
 *  events fail closed on a pre-0076 database (no cohort-wide
 *  fallback); batch-wide/targeted events retry in the old shape.
 *  Returns whether a row was queued (false = duplicate key, push
 *  unconfigured, or the insert failed). Best-effort by contract:
 *  callers never fail their own write because a notification did. */
async function queuePushEvent(
  env: PushEnv,
  event: {
    key: string; kind: string; title: string; body: string; navigate: string;
    cohortId?: string | null; semesterId?: string | null; userId?: string | null;
    at?: number;
  },
): Promise<boolean> {
  if (!pushConfigured(env)) return false;
  const semesterId = event.semesterId?.trim() || null;
  const at = event.at ?? now();
  const binds = [event.key, event.kind, event.title.slice(0, 160), event.body, event.navigate,
    event.cohortId ?? null, event.userId ?? null];
  const queued = await env.DB.prepare(
    "INSERT OR IGNORE INTO push_events (event_key, kind, title, body, navigate, cohort_id, user_id, semester_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(...binds, semesterId, at).run().catch(() => null);
  if (queued) return Number((queued as any).meta?.changes ?? 0) > 0;
  if (semesterId !== null) return false;
  const fallback = await env.DB.prepare(
    "INSERT OR IGNORE INTO push_events (event_key, kind, title, body, navigate, cohort_id, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(...binds, at).run().catch(() => null);
  return Number((fallback as any)?.meta?.changes ?? 0) > 0;
}

/** Queue an announcement push (manual admin broadcast/targeted, or a
 *  cohort/semester announcement). The authored copy travels with the
 *  event: title is the English (or only) title, body is a small JSON
 *  carrying both languages so the fan-out can pick per recipient
 *  without a schema change. A scheduled announcement carries its
 *  publish instant as created_at, like a future-opening exam, so
 *  students are told when it appears, not when it was written.
 *  Deduplicated by announcement id: re-publishing never re-pushes. */
export async function queueAnnouncementPush(
  env: PushEnv,
  event: {
    id: string; title: string; titleAr?: string | null;
    body: string; bodyAr?: string | null;
    cohortId?: string | null; semesterId?: string | null;
    userId?: string | null; publishAt?: number | null;
    expiresAt?: number | null;
  },
): Promise<boolean> {
  // An announcement that expires at or before the instant it could be
  // announced is never visible in the app; pushing its body anyway
  // would announce a notice students cannot open. (publishAt absent +
  // expiresAt in the past parses fine — the window check only compares
  // the two when both are present.)
  const announceAt = Math.max(now(), Number(event.publishAt) || 0);
  if (event.expiresAt != null && Number(event.expiresAt) <= announceAt) return false;
  const strip = (s: string) => s.replace(/[#>*_`[\]()!]/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
  return queuePushEvent(env, {
    key: `announcement:${event.id}`,
    kind: "announcement",
    title: event.title,
    body: JSON.stringify({
      en: strip(event.body),
      ...(event.bodyAr?.trim() ? { ar: strip(event.bodyAr) } : {}),
      ...(event.titleAr?.trim() ? { titleAr: event.titleAr.trim().slice(0, 160) } : {}),
    }),
    navigate: "/",
    cohortId: event.cohortId ?? null,
    semesterId: event.semesterId ?? null,
    userId: event.userId ?? null,
    at: announceAt,
  });
}

/** Is a queued cohort announcement still the live notice its push
 *  describes? The fan-out runs up to an hour (or a budget backlog)
 *  after queueing, and the event carries the authored body: an
 *  announcement withdrawn (unpublished/deleted) or expired in between
 *  must not be announced from the queue copy. A manual broadcast
 *  (cohort NULL) has no announcements row — it lives in the R2 file —
 *  so there is nothing to re-check and it stays live. A database
 *  error answers live: the recipient page needs the same database,
 *  so a transient failure sends nothing anyway, and tombstoning on a
 *  guess would lose a real announcement. */
export async function announcementStillLive(
  env: PushEnv,
  event: { event_key: string; cohort_id: string | null },
): Promise<boolean> {
  if (!event.cohort_id) return true;
  const id = event.event_key.startsWith("announcement:")
    ? event.event_key.slice("announcement:".length)
    : "";
  if (!id) return false;
  const stamp = now();
  const row = await env.DB.prepare(
    `SELECT 1 AS ok FROM announcements
      WHERE id = ? AND cohort_id = ? AND status = 'published'
        AND (publish_at IS NULL OR publish_at <= ?)
        AND (expires_at IS NULL OR expires_at > ?)`,
  ).bind(id, event.cohort_id, stamp, stamp).first().catch(() => undefined);
  if (row === undefined) return true;
  return row != null;
}

/** Queue a support-ticket update push to the ticket's owner. Only
 *  the subject travels (never the reply text) so a lock screen shows
 *  what it is about without leaking the conversation. Deduplicated
 *  by ticket + version: one push per admin update, retries free. */
export async function queueTicketPush(
  env: PushEnv,
  event: { ticketId: string; version: number; userId: string; subject: string },
): Promise<boolean> {
  return queuePushEvent(env, {
    key: `ticket:${event.ticketId}:${event.version}`,
    kind: "ticket",
    title: "Support update",
    body: event.subject.slice(0, 160),
    navigate: "/",
    userId: event.userId,
  });
}

/** Queue a content-correction push. One per pack per day: an admin
 *  fixing twenty questions in an afternoon is one notification, not
 *  twenty. Scoped to the pack's cohort/semester slice. */
export async function queueContentEditPush(
  env: PushEnv,
  event: { packUid: string; packTitle: string; packId?: string | null; cohortId?: string | null; semesterId?: string | null },
): Promise<boolean> {
  const day = new Date(now()).toISOString().slice(0, 10);
  const generic = packMustStayGeneric(event.packId, event.cohortId);
  return queuePushEvent(env, {
    key: `content-edit:${event.packUid}:${day}`,
    kind: "content-edit",
    title: "Content updated",
    body: generic ? GENERIC_PACK_DETAIL : encodePackDetail(event.packTitle.slice(0, 160), event.packId),
    // The uid navigate is recipient-visible payload: a paid pack's
    // correction lands on the home screen, naming nothing.
    navigate: generic ? "/" : `/qbank/?uid=${encodeURIComponent(event.packUid)}`,
    cohortId: event.cohortId ?? null,
    semesterId: event.semesterId ?? null,
  });
}

/** The copy one recipient actually sees for a queued event.
 *  Announcements carry authored copy in both languages (JSON in
 *  body); every other kind localizes its fixed title around the
 *  stored detail. Never empty: declarative Web Push must not be
 *  silent. */
export function eventPushCopy(
  event: { kind: string; title: string; body: string; navigate?: string; cohort_id?: string | null },
  language: string | null | undefined,
): { title: string; body: string } {
  if (event.kind === "announcement") {
    try {
      const parsed = JSON.parse(event.body) as { en?: string; ar?: string; titleAr?: string };
      if (language === "ar" && (parsed.titleAr || parsed.ar)) {
        return { title: parsed.titleAr || event.title, body: parsed.ar || parsed.en || event.title };
      }
      return { title: event.title, body: parsed.en || parsed.ar || event.title };
    } catch {
      return { title: event.title, body: event.body || event.title };
    }
  }
  if (event.kind === "ticket") return pushCopy(language, "ticket", event.body);
  if (event.kind === "review") return pushCopy(language, "review", event.body);
  if (event.kind === "content" || event.kind === "content-edit") {
    // Resolve here too, so no caller can render the stored JSON (or a
    // title whose pack turned paid) by skipping the fan-out verdict.
    const resolved = fanoutPackEvent({
      kind: event.kind, body: event.body, navigate: event.navigate ?? "/",
      cohort_id: event.cohort_id,
    });
    return pushCopy(language, event.kind, resolved.body);
  }
  return pushCopy(language, event.kind === "exam" ? "exam" : "content", event.body);
}

interface PushLedger { used: number; ceiling: number }
const remaining = (l: PushLedger) => l.ceiling - l.used;

interface PendingEvent {
  event_key: string;
  kind: string;
  title: string;
  body: string;
  navigate: string;
  cohort_id: string | null;
  semester_id?: string | null;
  user_id: string | null;
  fanout_cursor: string | null;
  fanout_attempts: number;
}

/** Queue due-review reminders as ordinary pending events.
 *
 *  The dedupe row used to be written already-sent BEFORE fanOut ran,
 *  so a crash (or the old LIMIT 500 scan never reaching a student)
 *  lost the reminder for that day. Now the row is the queue entry:
 *  INSERT OR IGNORE still deduplicates one per student per local
 *  day, sent_at stays NULL until the fan-out actually finishes, and
 *  the scan pages through every matching preference row by user_id
 *  instead of stopping at the first 500. Only students with at
 *  least one subscribed device queue, so subscribing later in the
 *  same hour still gets that day's reminder. */
async function queueDueReminders(env: PushEnv, ledger: PushLedger, sends: number): Promise<number> {
  let queued = 0;
  let cursor = "";
  for (;;) {
    // Queue every due reminder, not just what this run can send: the
    // acceptance window is 60 minutes, so a reminder not queued in its
    // hour is lost for the day, and the same first `sends` user_ids won
    // every day. Queued events wait pending for later runs; only the
    // ledger reserve bounds queueing (plus a sanity ceiling).
    if (queued >= Math.max(500, sends * 12)) break;
    if (remaining(ledger) < 1 + 1 + 8) break;
    ledger.used += 1;
    const prefs = await env.DB.prepare(
      `SELECT p.user_id, p.reminder_time, p.timezone, p.due_count FROM push_preferences p
       WHERE p.review_enabled = 1 AND p.reminder_time IS NOT NULL AND p.due_count > 0
         AND p.due_reported_at > ? AND p.user_id > ?
         AND EXISTS (SELECT 1 FROM push_subscriptions s WHERE s.user_id = p.user_id)
       ORDER BY p.user_id LIMIT ${REMINDER_SCAN_PAGE}`,
    ).bind(now() - 36 * 3600 * 1000, cursor)
      .all<{ user_id: string; reminder_time: string; timezone: string | null; due_count: number }>()
      .catch(() => null);
    const rows = prefs?.results ?? [];
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1].user_id;
    // Bind rows, not prepared statements: the survivors ride multi-row
    // INSERTs below (one statement per reminder sent 90 statements in
    // the batch for 90 rows), and the per-row fallback rebuilds its
    // statement from the same binds if the batch ever fails whole.
    const inserts: unknown[][] = [];
    const formatters = new Map<string, Intl.DateTimeFormat>();
    for (const pref of rows) {
      let localMinutes: number;
      let localDay: string;
      try {
        const tz = pref.timezone || "UTC";
        let formatter = formatters.get(tz);
        if (!formatter) {
          formatter = new Intl.DateTimeFormat("en-CA", {
            timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
            year: "numeric", month: "2-digit", day: "2-digit",
          });
          formatters.set(tz, formatter);
        }
        const parts = formatter.formatToParts(new Date(now()));
        const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
        localMinutes = Number(get("hour")) * 60 + Number(get("minute"));
        localDay = `${get("year")}-${get("month")}-${get("day")}`;
      } catch {
        continue;
      }
      // The cron runs hourly: fire at the first run at or after the
      // chosen time, never before it (19:30 -> the 20:00 run), i.e.
      // when the chosen time fell within the last hour. Comparing
      // minutes (not just the hour) and wrapping past midnight is
      // what lets a 23:30 choice fire at the 00:00 run instead of
      // falling between the 23:00 and 00:00 runs and never firing.
      // The dedupe key then carries the firing run's local day, so
      // a late-night choice still queues exactly once a day.
      const chosenMinutes = Number(pref.reminder_time.slice(0, 2)) * 60 + Number(pref.reminder_time.slice(3, 5));
      if ((localMinutes - chosenMinutes + 1440) % 1440 >= 60) continue;
      inserts.push([`review:${pref.user_id}:${localDay}`, "Reviews due", String(pref.due_count), pref.user_id, now()]);
    }
    inserts.splice(Math.max(0, Math.max(500, sends * 12) - queued));
    for (let i = 0; i < inserts.length; i += 90) {
      if (remaining(ledger) < 1 + 8) break;
      ledger.used += 1;
      const chunk = inserts.slice(i, i + 90);
      // 16 rows x 5 binds under the 100-bind ceiling: a 90-reminder
      // chunk sends 6 statements, not 90. INSERT OR IGNORE keeps the
      // one-per-student-per-day dedupe row for row, and meta.changes
      // on a multi-row statement counts the rows it actually landed,
      // so the queued total is the same number.
      const statements: D1PreparedStatement[] = [];
      for (let j = 0; j < chunk.length; j += 16) {
        const rowsChunk = chunk.slice(j, j + 16);
        statements.push(env.DB.prepare(
          `INSERT OR IGNORE INTO push_events (event_key, kind, title, body, navigate, user_id, created_at) VALUES ${rowsChunk.map(() => "(?, 'review', ?, ?, '/flashcards/', ?, ?)").join(", ")}`,
        ).bind(...rowsChunk.flat()));
      }
      const results = await env.DB.batch(statements).catch((err) => { console.warn("push reminder batch failed", err); return null; });
      if (results) {
        for (const r of results) queued += Number((r as any).meta?.changes ?? 0);
      } else {
        // Batch is transactional: one failure would lose the whole chunk's
        // reminders for the day. Fall back to per-row inserts.
        for (const binds of chunk) {
          if (remaining(ledger) < 1 + 8) break;
          ledger.used += 1;
          const r = await env.DB.prepare(
            "INSERT OR IGNORE INTO push_events (event_key, kind, title, body, navigate, user_id, created_at) VALUES (?, 'review', ?, ?, '/flashcards/', ?, ?)",
          ).bind(...binds).run().catch(() => null);
          if (!r) break;
          if (Number((r as any).meta?.changes ?? 0) > 0) queued += 1;
        }
      }
    }
    if (rows.length < REMINDER_SCAN_PAGE) break;
  }
  return queued;
}

/** One page of an event's recipients, strictly after the cursor.
 *  Only the cohort the content was published for (NULL = everyone),
 *  only the targeted student for a reminder, and only students who
 *  left the relevant alerts on. Membership, not home batch: a
 *  student in the cohort through user_cohorts (multi-membership) is
 *  eligible even when their account's home cohort is another batch
 *  — same rule as the realtime content poke. The home-cohort clause
 *  stays only for accounts with no membership row in that cohort (a
 *  left row is a removal, not a recipient); the fallback queries
 *  cover instances where user_cohorts does not exist yet.
 *
 *  A semester event (migration 0076) narrows that audience to the
 *  students whose CURRENT pointer in the batch sits in the event's
 *  semester: the membership pointer first, the legacy
 *  users.semester_id mirror only where the pointer is unset or no
 *  membership row exists (staff-scope's targetInSemester rule).
 *  History does not count — having opened a semester
 *  (user_semesters) is not being in it — so a sibling-semester
 *  student never hears about the other semester's content or exam.
 *  Semester NULL is batch-wide and keeps the whole-batch audience.
 *  The slice is judged at fan-out time, not queue time, so a
 *  student who moved semesters since the publish is judged by
 *  where they sit now; subscriptions carry no semester dimension. */
async function recipientPage(
  env: PushEnv,
  event: PendingEvent,
  cursor: string,
  limit: number,
  ledger: PushLedger,
): Promise<(PushSubscriptionRow & { language: string | null })[] | null> {
  const semesterId = event.semester_id?.trim() || null;
  // Targeted events (reminders) still honour a cohort/semester
  // restriction when one is set, and the users join drops orphaned
  // subscription/preference rows whose account is gone.
  const targeted = event.user_id ? "s.user_id = ? AND " : "";
  const query = (membership: boolean, semester: boolean) => env.DB.prepare(
    `SELECT s.id, s.user_id, s.endpoint, s.p256dh, s.auth, p.language FROM push_subscriptions s
     JOIN push_preferences p ON p.user_id = s.user_id
       AND (CASE WHEN ? = 'review' THEN p.review_enabled ELSE p.content_enabled END) = 1
     JOIN users u ON u.id = s.user_id
     WHERE ${targeted}s.id > ?
       AND (? IS NULL OR (u.cohort_id = ?${membership ? `
        AND NOT EXISTS (SELECT 1 FROM user_cohorts uc WHERE uc.user_id = u.id AND uc.cohort_id = ?)) OR EXISTS (SELECT 1 FROM user_cohorts uc WHERE uc.user_id = u.id AND uc.cohort_id = ? AND uc.left_at IS NULL)` : ")"})${semester ? `
       AND (? IS NULL OR ${membership
         ? `EXISTS (SELECT 1 FROM user_cohorts uc WHERE uc.user_id = u.id AND uc.cohort_id = ? AND uc.left_at IS NULL
              AND (uc.semester_id = ? OR (uc.semester_id IS NULL AND u.semester_id = ?)))
            OR (u.cohort_id = ? AND u.semester_id = ?
              AND NOT EXISTS (SELECT 1 FROM user_cohorts uc WHERE uc.user_id = u.id AND uc.cohort_id = ?))`
         : `(u.cohort_id = ? AND u.semester_id = ?)`})` : ""}
     ORDER BY s.id LIMIT ?`,
  );
  const binds = (membership: boolean, semester: boolean) => [
    event.kind,
    ...(event.user_id ? [event.user_id] : []),
    cursor,
    event.cohort_id, event.cohort_id,
    ...(membership ? [event.cohort_id, event.cohort_id] : []),
    ...(semester ? (membership
      ? [semesterId, event.cohort_id, semesterId, semesterId, event.cohort_id, semesterId, event.cohort_id]
      : [semesterId, event.cohort_id, semesterId]) : []),
    limit,
  ];
  const attempt = (membership: boolean, semester: boolean) =>
    query(membership, semester).bind(...binds(membership, semester))
      .all<PushSubscriptionRow & { language: string | null }>();
  // Fallbacks cover pre-membership / pre-semester-column instances.
  // A semester event never falls back to the unscoped query: if the
  // slice cannot be expressed, it sends to nobody this run rather
  // than to the whole batch.
  let page = await attempt(true, true).catch(() => null);
  if (!page && semesterId === null) { ledger.used += 1; page = await attempt(true, false).catch(() => null); }
  if (!page) { ledger.used += 1; page = await attempt(false, true).catch(() => null); }
  if (!page && semesterId === null) { ledger.used += 1; page = await attempt(false, false).catch(() => null); }
  return page ? page.results ?? [] : null;
}

/** The hourly fan-out, run from cron only when PUSH_CRON_ENABLED.
 *  Cleanup runs regardless of the gate (see the file header), but while
 *  the gate is closed the caller may defer it to the slow-sweep cadence
 *  with `cleanupDue: false` — zero statements that hour. An open gate
 *  always cleans first, due or not. */
export async function runPushCron(
  env: PushEnv,
  opts: { cleanupDue?: boolean } = {},
): Promise<{ events: number; reminders: number }> {
  const gateOpen = pushCronGateOpen(env);
  if (!gateOpen && opts.cleanupDue === false) return { events: 0, reminders: 0 };
  const stamp = now();
  // Events queued during the manual-test phase must not flood out
  // when the gate opens: anything pending for over 48h is dropped,
  // not sent. An event a fan-out is actively progressing (fresh
  // lease) is exempt — a large cohort legitimately takes several
  // hourly runs to reach — but an abandoned lease ages out too.
  const { sends, ceiling } = fanoutBudget(env);
  const ledger: PushLedger = { used: 2, ceiling };
  // Bounded like every other retention sweep (pruneRowsPerRun per run):
  // these statements used to touch every matching row at once, so
  // a backlog built up while the gate was closed billed the whole table
  // in the first hourly pass. The remainder drains over successive runs;
  // a stale row surviving one more hour is never sent either way, since
  // the fan-out below re-checks age through these same windows.
  // The two stale drops are one UPDATE: a review reminder is a
  // chosen-time nudge (six hours late it is noise, and may collide with
  // tomorrow's), everything else gets 48h — one OR over the same
  // sent_at/lease guards. The bound stays pruneRowsPerRun for the pair
  // (the per-run burn ceiling is the point of the bound; a mixed
  // backlog drains over one more run, and the age guard means a stale
  // row surviving that run is still never sent). Batched with the 30d
  // delete (same table, so a missing-table failure takes both or
  // neither, exactly the old per-statement catches' outcome) for one
  // subrequest.
  const pruneLimit = planLimits().pruneRowsPerRun;
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE push_events SET sent_at = ?, claimed_at = NULL, claim_token = NULL WHERE event_key IN (SELECT event_key FROM push_events WHERE sent_at IS NULL AND (claimed_at IS NULL OR claimed_at < ?) AND (created_at < ? OR (kind = 'review' AND created_at < ?)) LIMIT ?)",
    ).bind(stamp, stamp - FANOUT_LEASE_MS, stamp - 48 * 3600 * 1000, stamp - 6 * 3600 * 1000, pruneLimit),
    env.DB.prepare("DELETE FROM push_events WHERE event_key IN (SELECT event_key FROM push_events WHERE sent_at IS NOT NULL AND sent_at < ? LIMIT ?)")
      .bind(stamp - 30 * 24 * 3600 * 1000, pruneLimit),
  ]).catch(() => {});
  if (!gateOpen) return { events: 0, reminders: 0 };
  let budget = sends;
  if (budget <= 0) return { events: 0, reminders: 0 };
  const reminders = await queueDueReminders(env, ledger, sends);
  let events = 0;
  // Only as many pending rows as this run could touch, plus slack for
  // claim failures/dropped events — reading 250 rows hourly against a
  // 25-send budget was pure rows-read waste.
  const pendingLimit = Math.min(250, budget + 25);
  // Zero-cost events (claim lost, dropped, zero recipients) consume no
  // budget: a window full of them must not end the run with budget unspent
  // and real events behind. Refetch excluding what this run already saw,
  // bounded passes so a pathological queue still terminates.
  // Keyset pagination on the ordering itself — a NOT IN list of seen keys
  // would blow D1's 100 bound-parameter limit by the third pass.
  let keyset: { review: number; createdAt: number; eventKey: string } | null = null;
  let runStopped = false;
  for (let pass = 0; pass < 4 && budget > 0 && !runStopped; pass += 1) {
  if (remaining(ledger) < 7) break;
  ledger.used += 1;
  // Age guard in the WHERE, not just the cleanup above: the cleanup is
  // bounded per run now, so a stale backlog can outlive it — and an
  // event that never started (no cursor) past its window must still
  // never send. A started event (cursor saved) resumes however old it
  // is; a large cohort legitimately takes several runs to reach.
  const pendingQuery = (semester: boolean) => env.DB.prepare(
    `SELECT event_key, kind, title, body, navigate, cohort_id, ${semester ? "semester_id, " : ""}user_id, fanout_cursor, fanout_attempts, created_at
     FROM push_events
     WHERE sent_at IS NULL AND created_at <= ?
       AND (claimed_at IS NULL OR claimed_at <= ?)
       AND ((fanout_cursor IS NOT NULL AND fanout_cursor <> '')
         OR (created_at > ? AND (kind <> 'review' OR created_at > ?)))
       ${keyset ? "AND ((kind = 'review') > ? OR ((kind = 'review') = ? AND (created_at > ? OR (created_at = ? AND event_key > ?))))" : ""}
     ORDER BY (kind = 'review') ASC, created_at ASC, event_key ASC LIMIT ?`,
  ).bind(now(), now() - FANOUT_LEASE_MS, now() - 48 * 3600 * 1000, now() - 6 * 3600 * 1000, ...(keyset ? [keyset.review, keyset.review, keyset.createdAt, keyset.createdAt, keyset.eventKey] : []), pendingLimit).all<PendingEvent & { created_at: number }>();
  // Pre-0076 rows carry no semester slice to honour (and semester
  // events fail closed at queue time there, so nothing pending can
  // leak across semesters through this fallback).
  const pending: { results?: Array<PendingEvent & { created_at: number }> } | null =
    await pendingQuery(true).catch(() => { ledger.used += 1; return pendingQuery(false).catch(() => null); });
  const pendingRows: Array<PendingEvent & { created_at: number }> = pending?.results ?? [];
  if (!pendingRows.length) break;

  for (const event of pendingRows) {
    keyset = { review: event.kind === "review" ? 1 : 0, createdAt: Number(event.created_at) || 0, eventKey: event.event_key };
    if (budget <= 0) break;
    // Never claim work whose progress cannot be saved and finished:
    // claim + genericize persist (or announcement liveness) +
    // recipient page + one send + gone/save/done reserve.
    if (remaining(ledger) < 7) { runStopped = true; break; }
    if (event.kind === "announcement" && event.cohort_id) {
      // Withdrawn/expired since queueing: tombstone instead of
      // announcing the queue copy of a notice that is gone.
      ledger.used += 1;
      if (!(await announcementStillLive(env, event))) {
        ledger.used += 1;
        await env.DB.prepare(
          "UPDATE push_events SET sent_at = ?, claimed_at = NULL, claim_token = NULL WHERE event_key = ? AND sent_at IS NULL",
        ).bind(now(), event.event_key).run().catch(() => {});
        continue;
      }
    }
    ledger.used += 1;
    // Lease, do not claim-as-sent: sent_at is stamped only after
    // the last page, so a dead invocation loses nobody.
    const token = crypto.randomUUID();
    const claim = await env.DB.prepare(
      "UPDATE push_events SET claimed_at = ?, claim_token = ? WHERE event_key = ? AND sent_at IS NULL AND (claimed_at IS NULL OR claimed_at <= ?)",
    ).bind(now(), token, event.event_key, now() - FANOUT_LEASE_MS).run().catch(() => null);
    if (!claim || Number((claim as any).meta?.changes ?? 0) === 0) continue;

    // Re-decide the paid verdict at fan-out, not just queue time: a
    // pack made paid in the hour since queueing must not be named to
    // the cohort. Genericizing is persisted under our lease so a
    // later run (or a pack flipped back to free mid-fan-out) cannot
    // resurrect the title for the remaining pages; a failed persist
    // still sends generic from the local copy this run.
    const resolved = fanoutPackEvent(event);
    if (resolved.generic && (event.body !== resolved.body || event.navigate !== resolved.navigate)) {
      ledger.used += 1;
      await env.DB.prepare(
        "UPDATE push_events SET body = ?, navigate = ? WHERE event_key = ? AND claim_token = ? AND sent_at IS NULL",
      ).bind(resolved.body, resolved.navigate, event.event_key, token).run().catch(() => null);
    }
    // Only a generic verdict rewrites the local row: a free pack keeps
    // its stored JSON so eventPushCopy re-decides from the pack id
    // (mutating to the plain detail would lose the id and read back
    // as an unidentified legacy row).
    if (resolved.generic) event.body = resolved.body;
    event.navigate = resolved.navigate;

    let cursor = event.fanout_cursor ?? "";
    let attempts = Number(event.fanout_attempts) || 0;
    let completed = false;
    let stopped = false;
    let dropped = false;
    let firstPage = true;
    while (budget > 0 && !completed && !stopped && !dropped) {
      // Re-check the event before every page, not just at claim
      // time: an exam closed/converted/deleted while this run holds
      // the lease has its announcement tombstoned under us (sent_at
      // stamped, claim cleared), and a lease lost to another run
      // means that run owns the cursor now — either way the
      // remaining pages must not go out from here. One indexed read
      // per page bounds the overshoot to the page already in flight
      // when the drop landed. A failed check is a transient DB
      // failure (stop the run and release, like a retry failure);
      // a missing row is the drop, which is not a failure — move on
      // to the next event instead of stalling the queue behind it.
      // First page skips the live check: the claim just verified
      // sent_at/token moments ago. Later pages keep it.
      if (!firstPage) {
        ledger.used += 1;
        const live = await env.DB.prepare(
          "SELECT 1 AS ok FROM push_events WHERE event_key = ? AND claim_token = ? AND sent_at IS NULL",
        ).bind(event.event_key, token).first().catch(() => undefined);
        if (live === undefined) { stopped = true; break; }
        if (!live) { dropped = true; break; }
      }
      // Re-decide the paid verdict before every page, not only at
      // claim: a pack flipped paid (or billing turned unknown) while
      // this run pages through a large cohort genericized the copy
      // via eventPushCopy but left the claim-time uid navigate on
      // the remaining sends. Persist under the lease like the
      // claim-time verdict so later runs cannot resurrect it.
      if (!firstPage && (event.kind === "content" || event.kind === "content-edit")) {
        const redecided = fanoutPackEvent(event);
        if (redecided.generic && (event.body !== redecided.body || event.navigate !== redecided.navigate)) {
          ledger.used += 1;
          await env.DB.prepare(
            "UPDATE push_events SET body = ?, navigate = ? WHERE event_key = ? AND claim_token = ? AND sent_at IS NULL",
          ).bind(redecided.body, redecided.navigate, event.event_key, token).run().catch(() => null);
          event.body = redecided.body;
          event.navigate = redecided.navigate;
        }
      }
      // Billing is a 60s-cached config read: a long fan-out (a paid
      // budget pages for minutes) must re-ask once the cache ages,
      // or the per-page verdict below re-decides against the billing
      // the run started with and a pack flipped paid mid-run keeps
      // its title/uid for every remaining page. Within the TTL this
      // is a no-op; past it, one coalesced config read.
      await refreshWorkerPlan(env).catch(() => {});
      if (!firstPage && event.kind === "announcement" && event.cohort_id) {
        // Withdrawn/expired mid-fan-out: the claim-time check cannot
        // see it, and the queue copy would keep announcing a notice
        // that is gone to the remaining pages.
        ledger.used += 1;
        if (!(await announcementStillLive(env, event))) {
          ledger.used += 1;
          await env.DB.prepare(
            "UPDATE push_events SET sent_at = ?, claimed_at = NULL, claim_token = NULL WHERE event_key = ? AND sent_at IS NULL",
          ).bind(now(), event.event_key).run().catch(() => {});
          dropped = true;
          break;
        }
      }
      const wasFirstPage = firstPage;
      firstPage = false;
      const limit = Math.min(FANOUT_PAGE, budget, remaining(ledger) - (wasFirstPage ? 1 : 2) - 3);
      if (limit < 1) break;
      ledger.used += 1;
      const page = await recipientPage(env, event, cursor, limit, ledger);
      if (page === null) break; // query failed: release below, retry next run
      if (page.length === 0) { completed = true; break; }
      const goneIds: string[] = [];
      for (const sub of page) {
        const copy = eventPushCopy(event, sub.language);
        // Per send, not per page: eventPushCopy re-decides the body
        // for every recipient, but the navigate rode the page-level
        // verdict — a pack flipped paid mid-page (billing refreshed
        // above, or flipped in this isolate) leaked its uid to the
        // rest of the page even as the copy genericized.
        const navigate = (event.kind === "content" || event.kind === "content-edit")
          ? fanoutPackEvent(event).navigate
          : event.navigate;
        ledger.used += 1;
        const result = await sendPush(env, sub, { title: copy.title, body: copy.body, navigate });
        budget -= 1;
        if (result === "gone") goneIds.push(sub.id);
        if (result === "retry") {
          attempts += 1;
          if (attempts < FANOUT_MAX_ATTEMPTS) {
            // Stop at this subscription: the cursor stays behind
            // it, so the next run retries it first. Ending the
            // whole run is deliberate — a 5xx/429/subrequest-cap
            // failure will hit every event behind this one too.
            stopped = true;
            break;
          }
          // Poisoned subscription: skip it rather than block the
          // queue for another day.
          attempts = 0;
        } else {
          attempts = 0;
        }
        cursor = sub.id;
      }
      if (goneIds.length) {
        ledger.used += 1;
        // One IN delete for the page's dead devices (a page is at most
        // FANOUT_PAGE ids, under the bind ceiling), not one statement
        // per device in the batch. Same rows removed; a failed delete
        // is retried by the next fan-out that meets the dead endpoint,
        // exactly as a failed per-row batch was.
        await env.DB.prepare(
          `DELETE FROM push_subscriptions WHERE id IN (${goneIds.map(() => "?").join(", ")})`,
        ).bind(...goneIds).run().catch(() => {});
      }
      // Persist progress (and renew the lease) after every page.
      // Conditioned on our token: if the lease was lost mid-page,
      // another run owns the event now and we must not clobber
      // its cursor.
      ledger.used += 1;
      const saved = await env.DB.prepare(
        "UPDATE push_events SET fanout_cursor = ?, fanout_attempts = ?, claimed_at = ? WHERE event_key = ? AND claim_token = ? AND sent_at IS NULL",
      ).bind(cursor, attempts, now(), event.event_key, token).run().catch(() => null);
      if (!saved || Number((saved as any).meta?.changes ?? 0) === 0) { stopped = true; break; }
      if (!stopped && page.length < limit) completed = true;
    }

    if (completed) {
      ledger.used += 1;
      const done = await env.DB.prepare(
        "UPDATE push_events SET sent_at = ?, claimed_at = NULL, claim_token = NULL, fanout_cursor = ?, fanout_attempts = 0 WHERE event_key = ? AND claim_token = ? AND sent_at IS NULL",
      ).bind(now(), cursor, event.event_key, token).run().catch(() => null);
      if (done && Number((done as any).meta?.changes ?? 0) > 0) events += 1;
    } else if (!dropped) {
      // Budget spent, transient failure, or a failed page query:
      // release the lease so the next run resumes from the saved
      // cursor immediately instead of waiting out the lease. A
      // dropped event needs no release — the drop already cleared
      // the claim, and the run continues with the next event.
      ledger.used += 1;
      await env.DB.prepare(
        "UPDATE push_events SET claimed_at = NULL, claim_token = NULL WHERE event_key = ? AND claim_token = ? AND sent_at IS NULL",
      ).bind(event.event_key, token).run().catch(() => {});
    }
    if (stopped) { runStopped = true; break; }
  }
  if (pendingRows.length < pendingLimit) break;
  }
  return { events, reminders };
}
