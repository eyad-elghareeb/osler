/**
 * A semester-access request is a queue item for exactly one slice:
 * the batch/semester being requested INTO. The requester's current
 * memberships are not that slice — a semester admin of where the
 * student sits today (or of another batch the student also belongs
 * to) cannot open the request, so the push must not tell them the
 * student's name and target batch either (admin-push.ts header: "a
 * push never tells somebody about a queue they cannot open").
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { notifyAdmins } from "../admin-push";

const db = () => env.DB as any;

async function makeKeys() {
  const vapid = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const vapidJwk = await crypto.subtle.exportKey("jwk", vapid.privateKey);
  const vapidPublic = new Uint8Array(await crypto.subtle.exportKey("raw", vapid.publicKey));
  const b64 = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const ua = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const uaPublic = new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey));
  return {
    vapidPublic: b64(vapidPublic),
    vapidPrivate: vapidJwk.d as string,
    p256dh: b64(uaPublic),
    auth: b64(crypto.getRandomValues(new Uint8Array(16))),
  };
}

let pushEnv: any;
const sentTo: string[] = [];
const fakeFetch = async (url: string) => {
  sentTo.push(String(url));
  return new Response(null, { status: 201 });
};

beforeAll(async () => {
  const keys = await makeKeys();
  pushEnv = {
    DB: db(),
    VAPID_PUBLIC_KEY: keys.vapidPublic,
    VAPID_PRIVATE_KEY: keys.vapidPrivate,
    VAPID_SUBJECT: "mailto:test@example.com",
  };
  for (const t of [
    "admin_push_preferences", "push_subscriptions", "push_preferences", "push_events",
    "staff_grants", "user_cohorts", "users",
  ]) {
    await db().prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db().prepare("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, cohort_id TEXT)").run();
  await db().prepare("CREATE TABLE user_cohorts (user_id TEXT, cohort_id TEXT, semester_id TEXT, left_at INTEGER)").run();
  await db().prepare("CREATE TABLE staff_grants (id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, semester_id TEXT, role TEXT, revoked_at INTEGER)").run();
  await db().prepare("CREATE TABLE push_subscriptions (id TEXT PRIMARY KEY, user_id TEXT, endpoint TEXT, p256dh TEXT, auth TEXT)").run();
  await db().prepare("CREATE TABLE push_preferences (user_id TEXT PRIMARY KEY, language TEXT)").run();
  await db().prepare("CREATE TABLE push_events (event_key TEXT PRIMARY KEY, kind TEXT, title TEXT, body TEXT, navigate TEXT, cohort_id TEXT, created_at INTEGER, sent_at INTEGER)").run();

  const users: [string, string][] = [
    ["global-admin", "admin"],
    ["sem-a-admin", "student"],
    ["sem-b-admin", "student"],
    ["batch-b-admin", "student"],
    ["student-1", "student"],
  ];
  for (const [id, role] of users) {
    await db().prepare("INSERT INTO users (id, username, display_name, role, cohort_id) VALUES (?, ?, ?, ?, 'batch-a')")
      .bind(id, id, id, role).run();
    await db().prepare("INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?, ?)")
      .bind(`sub-${id}`, id, `https://web.push.apple.com/${id}`, keys.p256dh, keys.auth).run();
  }
  // The student sits in batch-a/sem-a today and also belongs to
  // batch-b/sem-x; the request below asks into batch-a/sem-b.
  await db().prepare(
    "INSERT INTO user_cohorts (user_id, cohort_id, semester_id, left_at) VALUES " +
    "('student-1', 'batch-a', 'sem-a', NULL), ('student-1', 'batch-b', 'sem-x', NULL)",
  ).run();
  await db().prepare(
    "INSERT INTO staff_grants (id, user_id, cohort_id, semester_id, role, revoked_at) VALUES " +
    "('g1', 'sem-a-admin', 'batch-a', 'sem-a', 'batch_admin', NULL), " +
    "('g2', 'sem-b-admin', 'batch-a', 'sem-b', 'batch_admin', NULL), " +
    "('g3', 'batch-b-admin', 'batch-b', 'sem-x', 'batch_admin', NULL)",
  ).run();
});

describe("semester request push scope", () => {
  it("reaches only the requested slice, not the requester's current slices", async () => {
    sentTo.length = 0;
    const result = await notifyAdmins(pushEnv, "semesterRequest", {
      cohortId: "batch-a", semesterId: "sem-b", subjectUserId: "student-1",
      excludeUserId: "student-1", detail: "student-1 · batch-a",
      navigate: "/admin/access/", fetchFn: fakeFetch as never,
    });
    expect(result.sent).toBe(2);
    expect(sentTo.sort()).toEqual([
      "https://web.push.apple.com/global-admin",
      "https://web.push.apple.com/sem-b-admin",
    ]);
  });
});
