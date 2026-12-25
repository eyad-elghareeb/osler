/**
 * Web Push, Worker-side.
 *
 * Two events only, by Eyad's decision: new content/exam published, and
 * a due-review reminder at a time the student chose (no default).
 * Everything else that could notify stays in-app.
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
 * hourly cron start notifying everyone.
 */

import type { Env } from "./env";
import { now } from "./core";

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
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  PUSH_CRON_ENABLED?: string;
}

export function pushConfigured(env: PushEnv): boolean {
  return Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY);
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

export type SendResult = "sent" | "gone" | "failed";

/** Send one notification to one subscription. 404/410 mean the
 *  subscription is dead; the caller deletes the row. */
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
  try {
    const [jwt, encrypted] = await Promise.all([vapidJwt(env, sub.endpoint), encryptPayload(sub, body)]);
    const response = await fetchFn(sub.endpoint, {
      method: "POST",
      // Never follow a redirect off the allowlisted push host: the
      // VAPID authorization must not travel to wherever a crafted
      // endpoint path bounces, and a 3xx is simply a failed send.
      redirect: "manual",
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
    return response.ok ? "sent" : "failed";
  } catch {
    return "failed";
  }
}

/** Fan one payload out to a set of subscriptions, deleting the dead. */
export async function fanOut(
  env: PushEnv,
  subs: PushSubscriptionRow[],
  payload: PushPayload,
): Promise<{ sent: number; gone: number; failed: number }> {
  const counts = { sent: 0, gone: 0, failed: 0 };
  for (const sub of subs) {
    const result = await sendPush(env, sub, payload);
    counts[result] += 1;
    if (result === "gone") {
      await env.DB.prepare("DELETE FROM push_subscriptions WHERE id = ?").bind(sub.id).run().catch(() => {});
    }
  }
  return counts;
}

/** Queue a content/exam-published event for the hourly fan-out.
 *  Deduplicated by key; a re-publish of the same object within the
 *  same day does not notify twice. Best-effort: publishing must never
 *  fail because notifications did. */
export async function queueContentPublished(
  env: PushEnv,
  event: { objectId: string; title: string; cohortId?: string | null },
): Promise<void> {
  if (!pushConfigured(env)) return;
  const day = new Date(now()).toISOString().slice(0, 10);
  await env.DB.prepare(
    "INSERT OR IGNORE INTO push_events (event_key, kind, title, body, navigate, cohort_id, created_at) VALUES (?, 'content', ?, ?, '/', ?, ?)",
  )
    .bind(`content:${event.objectId}:${day}`, "New content published", event.title.slice(0, 160), event.cohortId ?? null, now())
    .run()
    .catch(() => {});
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
  event: { examId: string; title: string; cohortId?: string | null; availableFrom?: number | null },
): Promise<void> {
  if (!pushConfigured(env)) return;
  const at = Math.max(now(), Number(event.availableFrom) || 0);
  await env.DB.prepare(
    "INSERT OR IGNORE INTO push_events (event_key, kind, title, body, navigate, cohort_id, created_at) VALUES (?, 'exam', ?, ?, ?, ?, ?)",
  )
    .bind(
      `exam:${event.examId}`,
      "New exam published",
      event.title.slice(0, 160),
      `/qbank/?tab=exams&exam=${encodeURIComponent(event.examId)}`,
      event.cohortId ?? null,
      at,
    )
    .run()
    .catch(() => {});
}

/** Keep a not-yet-sent exam announcement in step with admin edits
 *  (title, cohort, open instant). A sent event is history and is never
 *  rewritten; a missing event (push was unconfigured at creation) is
 *  queued fresh so configuring VAPID before the exam opens still
 *  announces it. */
export async function syncExamPublished(
  env: PushEnv,
  event: { examId: string; title: string; cohortId?: string | null; availableFrom?: number | null },
): Promise<void> {
  if (!pushConfigured(env)) return;
  const opensAt = Number(event.availableFrom) || 0;
  // Only a future open instant moves created_at. Preserving the
  // original stamp for an already-open exam keeps the fan-out's 48h
  // stale-drop honest: editing an old exam while the cron gate is
  // off must not revive its announcement as fresh.
  const updated = await env.DB.prepare(
    "UPDATE push_events SET body = ?, cohort_id = ?, created_at = CASE WHEN ? > ? THEN ? ELSE created_at END WHERE event_key = ? AND sent_at IS NULL",
  ).bind(event.title.slice(0, 160), event.cohortId ?? null, opensAt, now(), opensAt, `exam:${event.examId}`).run().catch(() => null);
  if (!updated || Number((updated as any).meta?.changes ?? 0) === 0) {
    // No pending row: either already sent (queueExamPublished's
    // INSERT OR IGNORE then no-ops on the surviving key) or never
    // queued. Only queue when the exam has not opened yet or opened
    // within the fan-out's 48h freshness window, so editing an old
    // exam never announces it as new.
    if (opensAt > now() - 48 * 3600 * 1000) await queueExamPublished(env, event);
  }
}

/** Drop a not-yet-sent exam announcement (exam closed/converted before
 *  the fan-out ran). */
export async function dropExamPublished(env: PushEnv, examId: string): Promise<void> {
  if (!pushConfigured(env)) return;
  await env.DB.prepare("DELETE FROM push_events WHERE event_key = ? AND sent_at IS NULL")
    .bind(`exam:${examId}`).run().catch(() => {});
}

export function pushCopy(language: string | null | undefined, kind: "content" | "exam" | "review" | "test", detail: string): { title: string; body: string } {
  if (language === "ar") {
    if (kind === "content") return { title: "محتوى جديد اتنشر", body: detail };
    if (kind === "exam") return { title: "امتحان جديد اتنشر", body: detail };
    if (kind === "review") return { title: "مراجعات مستحقة", body: `${detail} كارت مستني مراجعة.` };
    return { title: "إشعارات Osler شغالة", body: "ده إشعار تجريبي. المحتوى الجديد وتذكير المراجعة هيوصلوا هنا." };
  }
  if (kind === "content") return { title: "New content published", body: detail };
  if (kind === "exam") return { title: "New exam published", body: detail };
  if (kind === "review") return { title: "Reviews due", body: `${detail} cards are waiting for review.` };
  return { title: "Osler notifications are on", body: "This is a test notification. New content and review reminders will arrive here." };
}

/** The hourly fan-out, run from cron only when PUSH_CRON_ENABLED. */
export async function runPushCron(env: PushEnv): Promise<{ events: number; reminders: number }> {
  if (!pushConfigured(env) || env.PUSH_CRON_ENABLED !== "true") return { events: 0, reminders: 0 };
  let events = 0;
  // Events queued during the manual-test phase must not flood out when
  // the gate opens: anything older than 48h is dropped, not sent.
  await env.DB.prepare("UPDATE push_events SET sent_at = ? WHERE sent_at IS NULL AND created_at < ?").bind(now(), now() - 48 * 3600 * 1000).run().catch(() => {});
  await env.DB.prepare("DELETE FROM push_events WHERE sent_at IS NOT NULL AND sent_at < ?").bind(now() - 30 * 24 * 3600 * 1000).run().catch(() => {});
  const pending = await env.DB.prepare(
    "SELECT event_key, kind, title, body, navigate, cohort_id FROM push_events WHERE sent_at IS NULL AND created_at <= ? ORDER BY created_at ASC LIMIT 5",
  ).bind(now()).all<{ event_key: string; kind: string; title: string; body: string; navigate: string; cohort_id: string | null }>().catch(() => null);
  for (const event of pending?.results ?? []) {
    // Claim atomically so overlapping cron triggers never double-send.
    const claim = await env.DB.prepare("UPDATE push_events SET sent_at = ? WHERE event_key = ? AND sent_at IS NULL").bind(now(), event.event_key).run().catch(() => null);
    if (!claim || Number((claim as any).meta?.changes ?? 0) === 0) continue;
    // Only the cohort the content was published for (NULL = everyone),
    // and only students who left content alerts on.
    // Membership, not home batch: a student in the cohort through
    // user_cohorts (multi-membership) is eligible even when their
    // account's home cohort is another batch — same rule as the
    // realtime content poke. The home-cohort clause stays for
    // accounts with no membership row; the fallback query covers
    // instances where user_cohorts does not exist yet.
    const subsQuery = (membership: boolean) => env.DB.prepare(
      `SELECT s.id, s.user_id, s.endpoint, s.p256dh, s.auth, p.language FROM push_subscriptions s
       JOIN push_preferences p ON p.user_id = s.user_id AND p.content_enabled = 1
       JOIN users u ON u.id = s.user_id
       WHERE (? IS NULL OR u.cohort_id = ?${membership ? `
          OR EXISTS (SELECT 1 FROM user_cohorts uc WHERE uc.user_id = u.id AND uc.cohort_id = ? AND uc.left_at IS NULL)` : ""})
       ORDER BY s.id LIMIT 200`,
    );
    const subs = await subsQuery(true)
      .bind(event.cohort_id, event.cohort_id, event.cohort_id)
      .all<PushSubscriptionRow & { language: string | null }>()
      .catch(() => subsQuery(false).bind(event.cohort_id, event.cohort_id)
        .all<PushSubscriptionRow & { language: string | null }>().catch(() => null));
    for (const sub of subs?.results ?? []) {
      const copy = pushCopy(sub.language, event.kind === "exam" ? "exam" : "content", event.body);
      const result = await sendPush(env, sub, { title: copy.title, body: copy.body, navigate: event.navigate });
      if (result === "gone") await env.DB.prepare("DELETE FROM push_subscriptions WHERE id = ?").bind(sub.id).run().catch(() => {});
    }
    events += 1;
  }
  // Due-review reminders: only students who chose a time, whose local
  // hour is that time, and whose due report is fresh (<36h) and >0.
  // One per student per local day, deduplicated through push_events.
  let reminders = 0;
  const prefs = await env.DB.prepare(
    `SELECT user_id, reminder_time, timezone, due_count, language FROM push_preferences
     WHERE review_enabled = 1 AND reminder_time IS NOT NULL AND due_count > 0 AND due_reported_at > ?
     LIMIT 500`,
  ).bind(now() - 36 * 3600 * 1000).all<{ user_id: string; reminder_time: string; timezone: string | null; due_count: number; language: string | null }>().catch(() => null);
  for (const pref of prefs?.results ?? []) {
    let localHour: number;
    let localDay: string;
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: pref.timezone || "UTC", hour: "2-digit", hourCycle: "h23",
        year: "numeric", month: "2-digit", day: "2-digit",
      }).formatToParts(new Date(now()));
      const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
      localHour = Number(get("hour"));
      localDay = `${get("year")}-${get("month")}-${get("day")}`;
    } catch {
      continue;
    }
    // The cron runs hourly: fire at the first run at or after the
    // chosen time, never before it (19:30 -> the 20:00 run).
    const chosenMinutes = Number(pref.reminder_time.slice(0, 2)) * 60 + Number(pref.reminder_time.slice(3, 5));
    if (!(localHour * 60 >= chosenMinutes && localHour * 60 < chosenMinutes + 60)) continue;
    const key = `review:${pref.user_id}:${localDay}`;
    const inserted = await env.DB.prepare(
      "INSERT OR IGNORE INTO push_events (event_key, kind, title, body, navigate, created_at, sent_at) VALUES (?, 'review', ?, ?, '/flashcards/', ?, ?)",
    ).bind(key, "Reviews due", `${pref.due_count} cards are waiting for review.`, now(), now()).run().catch(() => null);
    if (!inserted || Number((inserted as any).meta?.changes ?? 0) === 0) continue;
    const subs = await env.DB.prepare(
      "SELECT id, user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ? LIMIT 10",
    ).bind(pref.user_id).all<PushSubscriptionRow>().catch(() => null);
    const copy = pushCopy(pref.language, "review", String(pref.due_count));
    await fanOut(env, subs?.results ?? [], { title: copy.title, body: copy.body, navigate: "/flashcards/" });
    reminders += 1;
  }
  return { events, reminders };
}
