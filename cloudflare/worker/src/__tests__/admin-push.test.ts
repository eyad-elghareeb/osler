/**
 * Admin push notifications: the internal alternative to the deferred
 * webhook. A staff member chooses per event what reaches their devices;
 * the audience mirrors the admin surface each event belongs to, so a
 * scoped (batch) admin only ever hears about their own cohort and a
 * global admin hears everything. Tickets stay instance-only, exactly
 * like the ticket queue itself.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ADMIN_PUSH_DEFAULTS,
  adminPushAudienceKinds,
  adminPushCopy,
  notifyAdmins,
  parseAdminPushToggles,
  readAdminPushPreferences,
  upsertAdminPushPreferences,
} from "../admin-push";

const db = () => env.DB as any;

// Real VAPID + subscription keys so sendPush actually encrypts and calls
// the injected fetch; the endpoint host is on the push allowlist.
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
  await db().prepare("CREATE TABLE user_cohorts (user_id TEXT, cohort_id TEXT, left_at INTEGER)").run();
  await db().prepare("CREATE TABLE staff_grants (id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, role TEXT, revoked_at INTEGER)").run();
  await db().prepare("CREATE TABLE push_subscriptions (id TEXT PRIMARY KEY, user_id TEXT, endpoint TEXT, p256dh TEXT, auth TEXT)").run();
  await db().prepare("CREATE TABLE push_preferences (user_id TEXT PRIMARY KEY, language TEXT)").run();
  await db().prepare("CREATE TABLE push_events (event_key TEXT PRIMARY KEY, kind TEXT, title TEXT, body TEXT, navigate TEXT, cohort_id TEXT, created_at INTEGER, sent_at INTEGER)").run();

  const users: [string, string, string][] = [
    // id, role, home cohort
    ["global-admin", "admin", "batch-a"],
    ["batch-a-admin", "student", "batch-a"],
    ["batch-b-admin", "student", "batch-b"],
    ["content-a", "student", "batch-a"],
    ["student-a", "student", "batch-a"],
    ["student-b", "student", "batch-b"],
  ];
  for (const [id, role, cohort] of users) {
    await db().prepare("INSERT INTO users (id, username, display_name, role, cohort_id) VALUES (?, ?, ?, ?, ?)")
      .bind(id, id, id, role, cohort).run();
    await db().prepare("INSERT INTO user_cohorts (user_id, cohort_id, left_at) VALUES (?, ?, NULL)").bind(id, cohort).run();
    await db().prepare("INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?, ?)")
      .bind(`sub-${id}`, id, `https://web.push.apple.com/${id}`, keys.p256dh, keys.auth).run();
  }
  await db().prepare("INSERT INTO staff_grants (id, user_id, cohort_id, role, revoked_at) VALUES ('g1', 'batch-a-admin', 'batch-a', 'batch_admin', NULL), ('g2', 'batch-b-admin', 'batch-b', 'batch_admin', NULL), ('g3', 'content-a', 'batch-a', 'content_admin', NULL)").run();
  await db().prepare("INSERT INTO push_preferences (user_id, language) VALUES ('global-admin', 'ar')").run();
});

describe("defaults", () => {
  it("ticket, registration, access request and question flags on; login off", () => {
    expect(ADMIN_PUSH_DEFAULTS).toEqual({
      ticketCreated: true,
      ticketReply: true,
      userRegistered: true,
      userLogin: false,
      semesterRequest: true,
      questionFlagged: true,
    });
  });

  it("a staff member with no stored row reads the defaults", async () => {
    expect(await readAdminPushPreferences(db(), "global-admin")).toEqual(ADMIN_PUSH_DEFAULTS);
  });

  it("copy is never empty in either language (no silent push)", () => {
    for (const kind of ["ticketCreated", "ticketReply", "userRegistered", "userLogin", "semesterRequest", "questionFlagged"] as const) {
      for (const lang of ["en", "ar"]) {
        const copy = adminPushCopy(lang, kind, "detail");
        expect(copy.title.length).toBeGreaterThan(0);
        expect(copy.body).toContain("detail");
      }
    }
  });

  it("toggle parsing refuses non-booleans and unknown events", () => {
    expect(parseAdminPushToggles({ userLogin: "yes" })).toEqual({ ok: false, field: "userLogin" });
    expect(parseAdminPushToggles({ nope: true })).toEqual({ ok: false, field: "nope" });
    expect(parseAdminPushToggles({ userLogin: true })).toEqual({ ok: true, value: { userLogin: true } });
  });
});

describe("cohort scoping", () => {
  it("a semester request in batch-a reaches the global and batch-a admins, never batch-b or content staff", async () => {
    sentTo.length = 0;
    const result = await notifyAdmins(pushEnv, "semesterRequest", {
      cohortId: "batch-a", detail: "student-a", navigate: "/admin/access/", fetchFn: fakeFetch as never,
    });
    expect(result.sent).toBe(2);
    expect(sentTo.sort()).toEqual([
      "https://web.push.apple.com/batch-a-admin",
      "https://web.push.apple.com/global-admin",
    ]);
  });

  it("a registration in batch-b does not leak to the batch-a admin", async () => {
    sentTo.length = 0;
    const result = await notifyAdmins(pushEnv, "userRegistered", {
      cohortId: "batch-b", subjectUserId: "student-b", detail: "student-b", navigate: "/admin/users/", fetchFn: fakeFetch as never,
    });
    expect(result.sent).toBe(2);
    expect(sentTo).not.toContain("https://web.push.apple.com/batch-a-admin");
    expect(sentTo.sort()).toEqual([
      "https://web.push.apple.com/batch-b-admin",
      "https://web.push.apple.com/global-admin",
    ]);
  });

  it("a question flag in batch-a reaches its content staff too, never batch-b", async () => {
    sentTo.length = 0;
    const result = await notifyAdmins(pushEnv, "questionFlagged", {
      cohortId: "batch-a", detail: "3", navigate: "/admin/question-flags/", fetchFn: fakeFetch as never,
    });
    expect(result.sent).toBe(3);
    expect(sentTo.sort()).toEqual([
      "https://web.push.apple.com/batch-a-admin",
      "https://web.push.apple.com/content-a",
      "https://web.push.apple.com/global-admin",
    ]);
  });

  it("content-only staff are offered only the question-flag toggle", async () => {
    expect(await adminPushAudienceKinds(db(), "content-a", "content_admin")).toEqual(["questionFlagged"]);
    expect(await adminPushAudienceKinds(db(), "batch-a-admin", "batch_admin")).toContain("semesterRequest");
    expect(await adminPushAudienceKinds(db(), "student-a", "student")).toEqual([]);
  });

  it("tickets are instance-only, like the ticket queue", async () => {
    sentTo.length = 0;
    const result = await notifyAdmins(pushEnv, "ticketCreated", {
      cohortId: "batch-a", detail: "#7 subject", navigate: "/admin/tickets/", fetchFn: fakeFetch as never,
    });
    expect(result.sent).toBe(1);
    expect(sentTo).toEqual(["https://web.push.apple.com/global-admin"]);
  });

  it("the actor never notifies themselves", async () => {
    sentTo.length = 0;
    const result = await notifyAdmins(pushEnv, "userRegistered", {
      cohortId: "batch-a", subjectUserId: "batch-a-admin", excludeUserId: "batch-a-admin",
      detail: "x", navigate: "/admin/users/", fetchFn: fakeFetch as never,
    });
    expect(sentTo).not.toContain("https://web.push.apple.com/batch-a-admin");
    expect(result.sent).toBe(1);
  });
});

describe("toggles", () => {
  it("toggle off means no send to that admin", async () => {
    await upsertAdminPushPreferences(db(), "global-admin", { semesterRequest: false }, Date.now());
    expect((await readAdminPushPreferences(db(), "global-admin")).semesterRequest).toBe(false);
    sentTo.length = 0;
    const result = await notifyAdmins(pushEnv, "semesterRequest", {
      cohortId: "batch-a", detail: "student-a", navigate: "/admin/access/", fetchFn: fakeFetch as never,
    });
    expect(result.sent).toBe(1);
    expect(sentTo).toEqual(["https://web.push.apple.com/batch-a-admin"]);
    await upsertAdminPushPreferences(db(), "global-admin", { semesterRequest: true }, Date.now());
  });

  it("login is off by default: nobody is sent anything", async () => {
    sentTo.length = 0;
    const result = await notifyAdmins(pushEnv, "userLogin", {
      cohortId: "batch-a", subjectUserId: "student-a", detail: "student-a", navigate: "/admin/users/", fetchFn: fakeFetch as never,
    });
    expect(result.sent).toBe(0);
    expect(sentTo).toEqual([]);
  });

  it("login, once enabled, is deduplicated to one alert per account per day", async () => {
    await upsertAdminPushPreferences(db(), "global-admin", { userLogin: true }, Date.now());
    sentTo.length = 0;
    const first = await notifyAdmins(pushEnv, "userLogin", {
      cohortId: "batch-a", subjectUserId: "student-a", detail: "student-a", navigate: "/admin/users/", fetchFn: fakeFetch as never,
    });
    const second = await notifyAdmins(pushEnv, "userLogin", {
      cohortId: "batch-a", subjectUserId: "student-a", detail: "student-a", navigate: "/admin/users/", fetchFn: fakeFetch as never,
    });
    expect(first.sent).toBe(1);
    expect(second.sent).toBe(0);
    expect(sentTo).toEqual(["https://web.push.apple.com/global-admin"]);
    await upsertAdminPushPreferences(db(), "global-admin", { userLogin: false }, Date.now());
  });
});

describe("recipient read cost", () => {
  it("a login event reads staff-sized rows, not every student's subscription", async () => {
    // Production shape: semester columns and the indexes the audience
    // branches ride (0062 subscriptions-by-user, 0044 grants-by-cohort,
    // 0075 partial legacy-admin).
    await db().prepare("ALTER TABLE staff_grants ADD COLUMN semester_id TEXT").run().catch(() => {});
    await db().prepare("ALTER TABLE user_cohorts ADD COLUMN semester_id TEXT").run().catch(() => {});
    await db().prepare("CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id)").run();
    await db().prepare("CREATE INDEX IF NOT EXISTS staff_grants_cohort ON staff_grants(cohort_id, role) WHERE revoked_at IS NULL").run();
    await db().prepare("CREATE INDEX IF NOT EXISTS idx_users_admin_role ON users(id) WHERE role = 'admin'").run();
    await db().prepare("CREATE INDEX IF NOT EXISTS user_cohorts_user_live ON user_cohorts(user_id, cohort_id) WHERE left_at IS NULL").run();
    // 1,000 subscribed students in the event's cohort. The old
    // subscription-driven recipient query examined every one of them
    // (plus users/preference probes) on every sign-in, toggle off or
    // not; the audience-first query must stay staff-sized.
    const seed: unknown[] = [];
    for (let i = 0; i < 1000; i++) {
      seed.push(db().prepare("INSERT INTO users (id, username, display_name, role, cohort_id) VALUES (?, ?, ?, 'student', 'batch-a')")
        .bind(`bulk-${i}`, `bulk-${i}`, `bulk-${i}`));
      seed.push(db().prepare("INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES (?, ?, 'https://web.push.apple.com/bulk', 'p', 'a')")
        .bind(`sub-bulk-${i}`, `bulk-${i}`));
    }
    await db().batch(seed);

    let rowsRead = 0;
    const countingDb = {
      prepare(sql: string) {
        const stmt: any = db().prepare(sql);
        const wrap = (s: any): any => ({
          bind: (...args: unknown[]) => wrap(s.bind(...args)),
          all: async () => {
            const r = await s.all();
            rowsRead += Number(r.meta?.rows_read ?? 0);
            return r;
          },
          first: async () => s.first(),
          run: async () => s.run(),
        });
        return wrap(stmt);
      },
      batch: (statements: unknown[]) => db().batch(statements),
    } as any;

    sentTo.length = 0;
    const result = await notifyAdmins({ ...pushEnv, DB: countingDb }, "userLogin", {
      cohortId: "batch-a", subjectUserId: "bulk-1", detail: "bulk-1",
      navigate: "/admin/users/", fetchFn: fakeFetch as never,
    });
    // Login alerts are off for every admin here, so nothing sends —
    // and finding that out must not scan the student body.
    expect(result.sent).toBe(0);
    expect(sentTo).toEqual([]);
    expect(rowsRead).toBeGreaterThan(0);
    expect(rowsRead).toBeLessThan(100);
  });
});
