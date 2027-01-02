import { describe, expect, it, vi } from "vitest";
import { isPushEndpoint, safeNavigate, sendPush } from "../push";

describe("push endpoint allowlist", () => {
  it("accepts the real push services", () => {
    expect(isPushEndpoint("https://fcm.googleapis.com/fcm/send/abc")).toBe(true);
    expect(isPushEndpoint("https://web.push.apple.com/Q123")).toBe(true);
    expect(isPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/abc")).toBe(true);
    expect(isPushEndpoint("https://wns2-am3p.notify.windows.com/w/?token=abc")).toBe(true);
  });
  it("refuses arbitrary and non-https endpoints (SSRF)", () => {
    expect(isPushEndpoint("https://example.com/hook")).toBe(false);
    expect(isPushEndpoint("http://fcm.googleapis.com/fcm/send/abc")).toBe(false);
    expect(isPushEndpoint("https://fcm.googleapis.com.evil.example/abc")).toBe(false);
    // A real endpoint never carries credentials or a non-default port;
    // both are a crafted subscription aiming at another service.
    expect(isPushEndpoint("https://fcm.googleapis.com:8443/fcm/send/abc")).toBe(false);
    expect(isPushEndpoint("https://user:pass@fcm.googleapis.com/fcm/send/abc")).toBe(false);
    expect(isPushEndpoint("not a url")).toBe(false);
  });
});

describe("safeNavigate", () => {
  it("keeps same-app paths, refuses open redirects", () => {
    expect(safeNavigate("/flashcards/")).toBe("/flashcards/");
    expect(safeNavigate("//evil.example/")).toBe("/");
    expect(safeNavigate("https://evil.example/")).toBe("/");
    // The URL parser strips tabs/newlines, so these would resolve to a
    // foreign host if a navigate guard only checked the first chars.
    expect(safeNavigate("/\t/evil.example/")).toBe("/");
    expect(safeNavigate("/\n/evil.example/")).toBe("/");
    expect(safeNavigate("/\\evil.example/")).toBe("/");
  });
});

describe("sendPush", () => {
  it("signs VAPID, encrypts aes128gcm, and reports gone on 410", async () => {
    const vapid = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const vapidJwk = await crypto.subtle.exportKey("jwk", vapid.privateKey);
    const vapidPublic = new Uint8Array(await crypto.subtle.exportKey("raw", vapid.publicKey));
    const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const ua = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const uaPublic = new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey));
    const env = {
      VAPID_PUBLIC_KEY: b64(vapidPublic),
      VAPID_PRIVATE_KEY: vapidJwk.d,
      VAPID_SUBJECT: "mailto:test@example.com",
    } as never;
    const sub = {
      id: "1", user_id: "u1",
      endpoint: "https://web.push.apple.com/Q123",
      p256dh: b64(uaPublic),
      auth: b64(crypto.getRandomValues(new Uint8Array(16))),
    };
    let seen: { url: string; init: RequestInit } | null = null;
    const gone = await sendPush(env, sub, { title: "Hi", body: "There", navigate: "/flashcards/" }, async (url, init) => {
      seen = { url: String(url), init: init ?? {} };
      return new Response(null, { status: 410 });
    });
    expect(gone).toBe("gone");
    const headers = seen!.init.headers as Record<string, string>;
    expect(headers.authorization).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
    expect(headers["content-encoding"]).toBe("aes128gcm");
    // A redirect must never carry the VAPID authorization off the
    // allowlisted push host.
    expect(seen!.init.redirect).toBe("manual");
    const body = seen!.init.body as Uint8Array;
    // aes128gcm header: 16 salt + 4 record size + 1 key length + 65 key.
    expect(body[20]).toBe(65);
    expect(body.length).toBeGreaterThan(86);
  });

  it("refuses to send without keys or to a foreign endpoint", async () => {
    const sub = { id: "1", user_id: "u1", endpoint: "https://example.com/x", p256dh: "", auth: "" };
    expect(await sendPush({} as never, sub, { title: "t", body: "b", navigate: "/" })).toBe("failed");
  });
});

import { GENERIC_PACK_DETAIL, announcementStillLive, dropExamPublished, eventPushCopy, fanOut, pushCopy, queueAnnouncementPush, queueContentEditPush, queueContentPublished, queueExamPublished, queueTicketPush, runPushCron, syncExamPublished } from "../push";
import { __setWorkerPlanForTests, invalidateWorkerPlan } from "../worker-plan";
import { EMPTY_BILLING, parseBillingSettings } from "../entitlements";
import { ACCESS_OPEN } from "../access";
import { EMPTY_COHORTS } from "../tenant";
import examsSource from "../exams.ts?raw";
import cronSource from "../cron.ts?raw";

/** Minimal D1 stand-in recording prepare/bind/run calls. */
function fakeDb(changes = 1) {
  const calls: { sql: string; binds: unknown[] }[] = [];
  const db = {
    prepare(sql: string) {
      const call = { sql, binds: [] as unknown[] };
      calls.push(call);
      return {
        bind(...args: unknown[]) { call.binds = args; return this; },
        async run() { return { meta: { changes } }; },
        async all() { return { results: [] }; },
        async first() { return null; },
      };
    },
    async batch(statements: unknown[]) {
      return statements.map(() => ({ meta: { changes } }));
    },
  };
  return { db: db as never, calls };
}
const configured = { VAPID_PUBLIC_KEY: "pub", VAPID_PRIVATE_KEY: "priv" };

describe("exam publish hook", () => {
  it("queues one exam event targeted at the cohort, deep-linking the exam", async () => {
    const { db, calls } = fakeDb();
    await queueExamPublished({ DB: db, ...configured } as never,
      { examId: "ex 1", title: "ENT final", cohortId: "batch-10", availableFrom: null });
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain("'exam'");
    expect(calls[0].binds[0]).toBe("exam:ex 1");
    expect(calls[0].binds[2]).toBe("ENT final");
    expect(calls[0].binds[3]).toBe("/qbank/?tab=exams&exam=ex%201");
    expect(calls[0].binds[4]).toBe("batch-10");
  });

  it("defers a future-opening exam to its open instant", async () => {
    const { db, calls } = fakeDb();
    const opens = Date.now() + 7 * 24 * 3600 * 1000;
    await queueExamPublished({ DB: db, ...configured } as never,
      { examId: "e2", title: "Later", cohortId: null, availableFrom: opens });
    expect(calls[0].binds[5]).toBeNull();
    expect(calls[0].binds[6]).toBe(opens);
  });

  it("queues nothing when VAPID is unconfigured", async () => {
    const { db, calls } = fakeDb();
    await queueExamPublished({ DB: db } as never, { examId: "e3", title: "X" });
    expect(calls).toHaveLength(0);
  });

  it("exam copy is localized and never empty (no silent push)", () => {
    expect(pushCopy("ar", "exam", "ENT").title).toContain("امتحان");
    expect(pushCopy("en", "exam", "ENT")).toEqual({ title: "New exam published", body: "ENT" });
    expect(pushCopy("ar", "content", "X").body).toBe("X");
  });

  it("creation/PATCH/close in exams.ts actually call the hook", () => {
    const src = examsSource as string;
    expect(src).toContain("await queueExamPublished(env,");
    expect(src).toContain("await syncExamPublished(env,");
    expect(src).toContain("await dropExamPublished(env, examId);");
    // Close, convert, delete and a PATCH of a closed/converted exam all
    // drop the announcement; deleting the exam used to leave it queued.
    expect(src.split("await dropExamPublished(env, examId);").length - 1).toBeGreaterThanOrEqual(4);
  });

  it("scheduled content publish is not silent", () => {
    const src = cronSource as string;
    expect(src).not.toContain("publishContentObject(env, obj.id, obj.created_by || \"system\", null, { silent: true })");
  });
});

describe("announcement / ticket / content-edit push (Eyad, 2026-12-30)", () => {
  it("queues a broadcast announcement with both languages for per-recipient copy", async () => {
    const { db, calls } = fakeDb();
    const queued = await queueAnnouncementPush({ DB: db, ...configured } as never, {
      id: "a1", title: "Exam moved", titleAr: "الامتحان اتأجل",
      body: "**ENT** moved to Sunday", bodyAr: "امتحان الأنف والأذن اتأجل للأحد",
    });
    expect(queued).toBe(true);
    expect(calls[0].binds[0]).toBe("announcement:a1");
    expect(calls[0].binds[1]).toBe("announcement");
    const stored = { kind: "announcement", title: String(calls[0].binds[2]), body: String(calls[0].binds[3]) };
    expect(eventPushCopy(stored, "en")).toEqual({ title: "Exam moved", body: "ENT moved to Sunday" });
    expect(eventPushCopy(stored, "ar")).toEqual({ title: "الامتحان اتأجل", body: "امتحان الأنف والأذن اتأجل للأحد" });
    // No Arabic authored: Arabic recipients still get the copy, never empty.
    const enOnly = { kind: "announcement", title: "Hi", body: JSON.stringify({ en: "Hello" }) };
    expect(eventPushCopy(enOnly, "ar")).toEqual({ title: "Hi", body: "Hello" });
  });

  it("targets one user and defers a scheduled announcement to publish time", async () => {
    const { db, calls } = fakeDb();
    const at = Date.now() + 3600_000;
    await queueAnnouncementPush({ DB: db, ...configured } as never, {
      id: "a2", title: "T", body: "B", userId: "u9", publishAt: at,
    });
    expect(calls[0].binds[6]).toBe("u9");
    expect(calls[0].binds[8]).toBe(at);
  });

  it("ticket push carries the subject only, deduped by version", async () => {
    const { db, calls } = fakeDb();
    await queueTicketPush({ DB: db, ...configured } as never, {
      ticketId: "t1", version: 3, userId: "u1", subject: "Cannot open ENT pack",
    });
    expect(calls[0].binds[0]).toBe("ticket:t1:3");
    expect(calls[0].binds[3]).toBe("Cannot open ENT pack");
    expect(eventPushCopy({ kind: "ticket", title: "x", body: "Cannot open ENT pack" }, "ar").title).toContain("الدعم");
  });

  it("content-edit push is one per pack per day, slice-scoped", async () => {
    const { db, calls } = fakeDb();
    await queueContentEditPush({ DB: db, ...configured } as never, {
      packUid: "ent-1", packTitle: "ENT", cohortId: "batch-10", semesterId: "s9",
    });
    expect(String(calls[0].binds[0])).toMatch(/^content-edit:ent-1:\d{4}-\d{2}-\d{2}$/);
    expect(calls[0].binds[5]).toBe("batch-10");
    expect(calls[0].binds[7]).toBe("s9");
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, EMPTY_COHORTS, new Set(), null, EMPTY_BILLING);
    expect(eventPushCopy({
      kind: "content-edit", title: "x", cohort_id: "batch-10",
      body: JSON.stringify({ packId: "qbank/ent", detail: "ENT" }),
    }, "en")).toEqual({ title: "Content updated", body: "ENT" });
    invalidateWorkerPlan();
  });

  it("queues nothing when VAPID is unconfigured", async () => {
    const { db, calls } = fakeDb();
    expect(await queueAnnouncementPush({ DB: db } as never, { id: "a3", title: "T", body: "B" })).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("never queues an announcement that expires before it can be announced", async () => {
    // publishAt absent + expiresAt in the past parses fine and is never
    // visible in the app, yet the push used to queue and send its body.
    const { db, calls } = fakeDb();
    expect(await queueAnnouncementPush({ DB: db, ...configured } as never, {
      id: "a4", title: "T", body: "B", cohortId: "batch-10", expiresAt: Date.now() - 1000,
    })).toBe(false);
    const publishAt = Date.now() + 3600_000;
    expect(await queueAnnouncementPush({ DB: db, ...configured } as never, {
      id: "a5", title: "T", body: "B", cohortId: "batch-10", publishAt, expiresAt: publishAt,
    })).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("a cohort announcement withdrawn or expired before fan-out is no longer live", async () => {
    const event = { event_key: "announcement:a6", cohort_id: "batch-10" };
    // fakeDb().first() answers null: no live row (withdrawn/expired).
    const { db } = fakeDb();
    expect(await announcementStillLive({ DB: db } as never, event)).toBe(false);
    // A manual broadcast has no announcements row to re-check.
    expect(await announcementStillLive({ DB: db } as never,
      { event_key: "announcement:manual-1", cohort_id: null })).toBe(true);
    const liveDb = {
      prepare: () => ({
        bind() { return this; },
        async first() { return { ok: 1 }; },
      }),
    };
    expect(await announcementStillLive({ DB: liveDb } as never, event)).toBe(true);
  });
});

describe("runPushCron gate", () => {
  it("stays off until PUSH_CRON_ENABLED=true, running only the stale cleanup", async () => {
    const { db, calls } = fakeDb();
    const env = { DB: db, ...configured } as never;
    expect(await runPushCron(env)).toEqual({ events: 0, reminders: 0 });
    expect(await runPushCron({ ...(env as object), PUSH_CRON_ENABLED: "false" } as never))
      .toEqual({ events: 0, reminders: 0 });
    // Cleanup runs outside the gate so the queue cannot accumulate
    // during the manual-test phase and flood out when it opens —
    // but nothing is selected for sending and nothing is sent.
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.sql.includes("48") || c.sql.startsWith("UPDATE push_events SET sent_at") || c.sql.startsWith("DELETE FROM push_events"))).toBe(true);
    expect(calls.some((c) => c.sql.includes("fanout_cursor"))).toBe(false);
  });

  it("when enabled, only fans out events whose time has arrived, to cohort members", async () => {
    const { db, calls } = fakeDb(0);
    await runPushCron({ DB: db, ...configured, PUSH_CRON_ENABLED: "true" } as never);
    const pending = calls.find((c) => c.sql.includes("fanout_cursor") && c.sql.includes("FROM push_events"));
    expect(pending?.sql).toContain("created_at <= ?");
    expect(pending?.sql).toContain("kind");
  });
});

describe("fanOut dead-subscription cleanup", () => {
  it("deletes the row on 404 and 410, keeps it on success", async () => {
    const vapid = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const vapidJwk = await crypto.subtle.exportKey("jwk", vapid.privateKey);
    const vapidPublic = new Uint8Array(await crypto.subtle.exportKey("raw", vapid.publicKey));
    const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const ua = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const uaPublic = new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey));
    const mkSub = (id: string) => ({
      id, user_id: "u1", endpoint: `https://web.push.apple.com/${id}`,
      p256dh: b64(uaPublic), auth: b64(crypto.getRandomValues(new Uint8Array(16))),
    });
    const statuses: Record<string, number> = { gone404: 404, gone410: 410, alive: 201 };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) =>
      new Response(null, { status: statuses[String(url).split("/").pop()!] })) as never;
    try {
      const { db, calls } = fakeDb();
      const env = { DB: db, VAPID_PUBLIC_KEY: b64(vapidPublic), VAPID_PRIVATE_KEY: vapidJwk.d } as never;
      const counts = await fanOut(env, [mkSub("gone404"), mkSub("gone410"), mkSub("alive")],
        { title: "T", body: "B", navigate: "/" });
      expect(counts).toEqual({ sent: 1, gone: 2, failed: 0 });
      const deletes = calls.filter((c) => c.sql.startsWith("DELETE FROM push_subscriptions"));
      expect(deletes.map((c) => c.binds[0]).sort()).toEqual(["gone404", "gone410"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

import { beforeEach } from "vitest";
import { env as workerEnv } from "cloudflare:test";

/** Real D1 (miniflare) fan-out tests: the pagination/cursor/lease
 *  behaviour is SQL semantics, so a recording fake cannot prove it.
 *  Tables carry the 0062 + 0065 shape. Sends go to a mocked fetch —
 *  no real push ever leaves. */
describe("runPushCron fan-out pagination and resume", () => {
  const db = () => (workerEnv as any).DB as D1Database;
  let vapid: { publicKey: string; privateKey: string };
  let uaPublicB64: string;
  const b64 = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const authB64 = () => b64(crypto.getRandomValues(new Uint8Array(16)));
  const subId = (n: number) => `sub-${String(n).padStart(4, "0")}`;

  async function seedStudents(count: number, opts: { review?: boolean; reminderHourUtc?: number } = {}) {
    const nowMs = Date.now();
    const stmts: D1PreparedStatement[] = [];
    for (let i = 1; i <= count; i++) {
      const userId = `user-${String(i).padStart(4, "0")}`;
      stmts.push(db().prepare("INSERT INTO users (id, cohort_id) VALUES (?, 'batch-10')").bind(userId));
      stmts.push(db().prepare(
        `INSERT INTO push_preferences (user_id, content_enabled, review_enabled, reminder_time, timezone, due_count, due_reported_at, language, updated_at)
         VALUES (?, 1, ?, ?, 'UTC', 7, ?, 'en', ?)`,
      ).bind(userId, opts.review ? 1 : 0,
        opts.reminderHourUtc === undefined ? null : `${String(opts.reminderHourUtc).padStart(2, "0")}:00`,
        nowMs, nowMs));
      stmts.push(db().prepare(
        "INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).bind(subId(i), userId, `https://web.push.apple.com/${subId(i)}`, uaPublicB64, authB64(), nowMs, nowMs));
    }
    await db().batch(stmts);
  }

  async function queueContentEvent(key = "content:pack-1:today", createdAt = Date.now()) {
    await db().prepare(
      "INSERT INTO push_events (event_key, kind, title, body, navigate, cohort_id, created_at) VALUES (?, 'content', 'New content published', 'ENT notes', '/', 'batch-10', ?)",
    ).bind(key, createdAt).run();
  }

  const cronEnv = (extra: Record<string, string> = {}) => ({
    DB: db(),
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
    VAPID_SUBJECT: "mailto:test@example.com",
    PUSH_CRON_ENABLED: "true",
    ...extra,
  }) as never;

  /** Mock fetch recording endpoint tails; statusFor decides per id. */
  function mockFetch(statusFor: (id: string) => number = () => 201) {
    const sent: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      const id = String(url).split("/").pop()!;
      sent.push(id);
      return new Response(null, { status: statusFor(id) });
    }) as never;
    return { sent, restore: () => { globalThis.fetch = original; } };
  }

  const eventRow = async (key: string) =>
    db().prepare("SELECT sent_at, fanout_cursor, claimed_at, fanout_attempts FROM push_events WHERE event_key = ?")
      .bind(key).first<any>();

  beforeEach(async () => {
    if (!vapid) {
      const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
      vapid = {
        publicKey: b64(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
        privateKey: jwk.d!,
      };
      const ua = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
      uaPublicB64 = b64(new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey)));
    }
    for (const table of ["push_events", "push_subscriptions", "push_preferences", "user_cohorts", "users"]) {
      await db().prepare(`DROP TABLE IF EXISTS ${table}`).run();
    }
    await db().batch([
      db().prepare("CREATE TABLE users (id TEXT PRIMARY KEY, cohort_id TEXT)"),
      db().prepare("CREATE TABLE user_cohorts (user_id TEXT, cohort_id TEXT, left_at INTEGER)"),
      db().prepare(`CREATE TABLE push_subscriptions (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL, auth TEXT NOT NULL, user_agent TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`),
      db().prepare(`CREATE TABLE push_preferences (
        user_id TEXT PRIMARY KEY, content_enabled INTEGER NOT NULL DEFAULT 1,
        review_enabled INTEGER NOT NULL DEFAULT 0, reminder_time TEXT, timezone TEXT,
        due_count INTEGER NOT NULL DEFAULT 0, due_reported_at INTEGER, language TEXT,
        updated_at INTEGER NOT NULL)`),
      db().prepare(`CREATE TABLE push_events (
        event_key TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
        body TEXT NOT NULL, navigate TEXT NOT NULL, cohort_id TEXT,
        created_at INTEGER NOT NULL, sent_at INTEGER,
        user_id TEXT, fanout_cursor TEXT, claimed_at INTEGER,
        claim_token TEXT, fanout_attempts INTEGER NOT NULL DEFAULT 0)`),
    ]);
  });

  it("reaches every recipient past 200 across runs, exactly once", async () => {
    await seedStudents(250);
    await queueContentEvent();
    const mock = mockFetch();
    try {
      // Budget pinned at 200/run: the old code claimed the event
      // and silently dropped recipients 201-250 forever.
      const first = await runPushCron(cronEnv({ PUSH_FANOUT_BUDGET_PER_RUN: "200", BULK_OP_BUDGET: "900" }));
      expect(first.events).toBe(0);
      expect(mock.sent).toHaveLength(200);
      let row = await eventRow("content:pack-1:today");
      expect(row.sent_at).toBeNull();
      expect(row.fanout_cursor).toBe(subId(200));
      expect(row.claimed_at).toBeNull();

      const second = await runPushCron(cronEnv({ PUSH_FANOUT_BUDGET_PER_RUN: "200", BULK_OP_BUDGET: "900" }));
      expect(second.events).toBe(1);
      expect(mock.sent).toHaveLength(250);
      expect(new Set(mock.sent).size).toBe(250);
      row = await eventRow("content:pack-1:today");
      expect(row.sent_at).not.toBeNull();
    } finally { mock.restore(); }
  }, 30_000);

  it("resumes from the saved cursor with a small per-run budget", async () => {
    await seedStudents(25);
    await queueContentEvent();
    const mock = mockFetch();
    try {
      const env = cronEnv({ PUSH_FANOUT_BUDGET_PER_RUN: "10" });
      await runPushCron(env);
      expect(mock.sent).toHaveLength(10);
      expect((await eventRow("content:pack-1:today")).fanout_cursor).toBe(subId(10));
      await runPushCron(env);
      expect(mock.sent).toHaveLength(20);
      const last = await runPushCron(env);
      expect(last.events).toBe(1);
      expect(mock.sent).toHaveLength(25);
      expect(new Set(mock.sent).size).toBe(25);
      expect((await eventRow("content:pack-1:today")).sent_at).not.toBeNull();
    } finally { mock.restore(); }
  }, 30_000);

  it("fans a semester exam event out to that semester only", async () => {
    await db().batch([
      db().prepare("ALTER TABLE users ADD COLUMN semester_id TEXT"),
      db().prepare("ALTER TABLE user_cohorts ADD COLUMN semester_id TEXT"),
      db().prepare("ALTER TABLE push_events ADD COLUMN semester_id TEXT"),
    ]);
    await seedStudents(3);
    await db().batch([
      db().prepare("INSERT INTO user_cohorts (user_id, cohort_id, left_at, semester_id) VALUES ('user-0001', 'batch-10', NULL, 's9')"),
      db().prepare("INSERT INTO user_cohorts (user_id, cohort_id, left_at, semester_id) VALUES ('user-0002', 'batch-10', NULL, 's10')"),
      // No membership row: the legacy home pointer decides.
      db().prepare("UPDATE users SET semester_id = 's9' WHERE id = 'user-0003'"),
      db().prepare(
        "INSERT INTO push_events (event_key, kind, title, body, navigate, cohort_id, semester_id, created_at) VALUES ('exam:s9-exam', 'exam', 'New exam published', 'S9 exam', '/', 'batch-10', 's9', ?)",
      ).bind(Date.now()),
    ]);
    const mock = mockFetch();
    try {
      const result = await runPushCron(cronEnv());
      expect(result.events).toBe(1);
      expect(mock.sent).toEqual([subId(1), subId(3)]);
    } finally { mock.restore(); }
  }, 30_000);

  it("deletes dead subscriptions on 404 and 410 mid-fan-out and completes", async () => {
    await seedStudents(6);
    await queueContentEvent();
    const mock = mockFetch((id) => (id === subId(2) ? 404 : id === subId(5) ? 410 : 201));
    try {
      const result = await runPushCron(cronEnv());
      expect(result.events).toBe(1);
      expect(mock.sent).toHaveLength(6);
      const remaining = await db().prepare("SELECT id FROM push_subscriptions ORDER BY id").all<any>();
      expect(remaining.results.map((r: any) => r.id)).toEqual([subId(1), subId(3), subId(4), subId(6)]);
      expect((await eventRow("content:pack-1:today")).sent_at).not.toBeNull();
    } finally { mock.restore(); }
  }, 30_000);

  it("stops at a transient failure and retries that subscription first next run", async () => {
    await seedStudents(5);
    await queueContentEvent();
    let failThird = true;
    const mock = mockFetch((id) => (failThird && id === subId(3) ? 500 : 201));
    try {
      await runPushCron(cronEnv());
      // 1 and 2 delivered, 3 hit the 500 and stopped the run;
      // 4 and 5 were not burned past the failure.
      expect(mock.sent).toEqual([subId(1), subId(2), subId(3)]);
      let row = await eventRow("content:pack-1:today");
      expect(row.sent_at).toBeNull();
      expect(row.fanout_cursor).toBe(subId(2));
      expect(row.fanout_attempts).toBe(1);

      failThird = false;
      const second = await runPushCron(cronEnv({ PUSH_FANOUT_BUDGET_PER_RUN: "200", BULK_OP_BUDGET: "900" }));
      expect(second.events).toBe(1);
      expect(mock.sent).toEqual([subId(1), subId(2), subId(3), subId(3), subId(4), subId(5)]);
      row = await eventRow("content:pack-1:today");
      expect(row.sent_at).not.toBeNull();
      expect(row.fanout_attempts).toBe(0);
    } finally { mock.restore(); }
  }, 30_000);

  it("queues a reminder for a student past the old 500-row scan cap", async () => {
    const hourUtc = new Date().getUTCHours();
    // 501 students whose reminder hour is not now fill the first
    // scan page; the one student due now sorts after them. The old
    // LIMIT 500 scan never reached her, and the dedupe row was
    // written sent before fanOut, so the day was lost either way.
    await seedStudents(501, { review: true, reminderHourUtc: (hourUtc + 12) % 24 });
    const nowMs = Date.now();
    await db().batch([
      db().prepare("INSERT INTO users (id, cohort_id) VALUES ('user-9999', 'batch-10')"),
      db().prepare(
        `INSERT INTO push_preferences (user_id, content_enabled, review_enabled, reminder_time, timezone, due_count, due_reported_at, language, updated_at)
         VALUES ('user-9999', 1, 1, ?, 'UTC', 7, ?, 'en', ?)`,
      ).bind(`${String(hourUtc).padStart(2, "0")}:00`, nowMs, nowMs),
      db().prepare(
        "INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at, updated_at) VALUES ('sub-9999', 'user-9999', 'https://web.push.apple.com/sub-9999', ?, ?, ?, ?)",
      ).bind(uaPublicB64, authB64(), nowMs, nowMs),
    ]);
    const mock = mockFetch();
    try {
      const result = await runPushCron(cronEnv());
      expect(result.reminders).toBe(1);
      expect(mock.sent).toEqual(["sub-9999"]);
      const rows = await db().prepare("SELECT event_key, sent_at FROM push_events").all<any>();
      expect(rows.results).toHaveLength(1);
      expect(rows.results[0].event_key).toContain("review:user-9999:");
      expect(rows.results[0].sent_at).not.toBeNull();
      // Same hour again: dedupe holds, nothing re-queues or re-sends.
      const again = await runPushCron(cronEnv());
      expect(again.reminders).toBe(0);
      expect(mock.sent).toEqual(["sub-9999"]);
    } finally { mock.restore(); }
  }, 30_000);

  it("queues a 23:30 reminder at the 00:00 run, exactly once", async () => {
    // The hourly cron compares against the chosen time, not just its
    // hour: a 23:01-23:59 choice used to fall between the 23:00 run
    // (too early) and the 00:00 run (outside the old +60 window
    // measured from the hour start) and never fired at all.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T00:00:00.000Z"));
    try {
      await seedStudents(1, { review: true });
      await db().prepare("UPDATE push_preferences SET reminder_time = '23:30', due_reported_at = ?")
        .bind(Date.now()).run();
      const mock = mockFetch();
      try {
        const result = await runPushCron(cronEnv());
        expect(result.reminders).toBe(1);
        expect(mock.sent).toEqual([subId(1)]);
        const rows = await db().prepare("SELECT event_key FROM push_events").all<any>();
        expect(rows.results).toHaveLength(1);
        expect(rows.results[0].event_key).toContain("review:user-0001:");
        // Same hour again: dedupe holds, nothing re-queues or re-sends.
        const again = await runPushCron(cronEnv());
        expect(again.reminders).toBe(0);
        expect(mock.sent).toEqual([subId(1)]);
      } finally { mock.restore(); }
    } finally { vi.useRealTimers(); }
  }, 30_000);

  it("announces an exam brought forward instead of waiting for its old open instant", async () => {
    const env = cronEnv();
    const opens = Date.now() + 7 * 24 * 3600 * 1000;
    await queueExamPublished(env,
      { examId: "e-forward", title: "ENT final", cohortId: "batch-10", availableFrom: opens });
    const createdAt = async (key: string) =>
      (await db().prepare("SELECT created_at FROM push_events WHERE event_key = ?").bind(key).first<any>()).created_at;
    expect(await createdAt("exam:e-forward")).toBe(opens);
    // Pushed later still defers to the new open instant.
    const later = opens + 24 * 3600 * 1000;
    await syncExamPublished(env,
      { examId: "e-forward", title: "ENT final", cohortId: "batch-10", availableFrom: later });
    expect(await createdAt("exam:e-forward")).toBe(later);
    // Brought forward to already-open: the pending announcement must
    // become due now, not stay stamped at the original future open
    // (the fan-out only picks up created_at <= now, so it would have
    // announced after the exam may already have closed).
    const before = Date.now();
    await syncExamPublished(env,
      { examId: "e-forward", title: "ENT final", cohortId: "batch-10", availableFrom: Date.now() - 3600 * 1000 });
    const due = await createdAt("exam:e-forward");
    expect(due).toBeLessThanOrEqual(Date.now());
    expect(due).toBeGreaterThanOrEqual(before);
    // An already-old pending event is not revived as fresh by an
    // edit: the 48h stale-drop honesty is unchanged.
    const stale = Date.now() - 72 * 3600 * 1000;
    await db().prepare(
      "INSERT INTO push_events (event_key, kind, title, body, navigate, cohort_id, created_at) VALUES ('exam:e-old', 'exam', 'New exam published', 'Old', '/', 'batch-10', ?)",
    ).bind(stale).run();
    await syncExamPublished(env,
      { examId: "e-old", title: "Old", cohortId: "batch-10", availableFrom: Date.now() - 3600 * 1000 });
    expect(await createdAt("exam:e-old")).toBe(stale);
  }, 30_000);

  it("stops at the next page when the exam is closed mid-lease", async () => {
    await seedStudents(120);
    // Budget pinned above the 50-send page: the default (25) would stop
    // mid-page and this test is about the page-boundary re-check.
    const env = cronEnv({ PUSH_FANOUT_BUDGET_PER_RUN: "200", BULK_OP_BUDGET: "900" }) as any;
    await queueExamPublished(env,
      { examId: "e-close", title: "ENT final", cohortId: "batch-10", availableFrom: null });
    // Exam first in the queue, a content event behind it: dropping the
    // exam must not stall the rest of the run either.
    await db().prepare("UPDATE push_events SET created_at = created_at - 1000 WHERE event_key = 'exam:e-close'").run();
    await queueContentEvent();
    // Close the exam in the window the old code never re-checked:
    // after page 1's cursor is persisted (lease held, claimed_at set)
    // and before page 2 is read. The wrapper fires dropExamPublished
    // exactly there, the way the admin close route would.
    let dropped = false;
    const wrap = (stmt: any, sql: string): any => ({
      bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
      run: async () => {
        const result = await stmt.run();
        if (!dropped && sql.includes("SET fanout_cursor")) {
          dropped = true;
          await dropExamPublished(env, "e-close");
        }
        return result;
      },
      all: () => stmt.all(),
      first: () => stmt.first(),
    });
    env.DB = {
      prepare: (sql: string) => wrap(db().prepare(sql), sql),
      batch: async (stmts: any[]) => {
        const out = [];
        for (const stmt of stmts) out.push(await stmt.run());
        return out;
      },
    };
    const mock = mockFetch();
    try {
      const result = await runPushCron(env);
      expect(dropped).toBe(true);
      // Page 1 of the exam announcement went out before the close;
      // pages 2-3 must not. The content event behind it still fans
      // out to everyone in the same run (50 + 120 sends, 1 event).
      expect(mock.sent).toHaveLength(170);
      expect(result.events).toBe(1);
      const row = await eventRow("exam:e-close");
      expect(row.sent_at).not.toBeNull();
      expect(row.claimed_at).toBeNull();
      expect(row.fanout_cursor).toBe(subId(50));
      // A later edit of the closed exam must not resurrect the
      // announcement (the dropped row is the dedupe tombstone), and
      // the next run sends nothing more for it.
      await syncExamPublished(cronEnv(),
        { examId: "e-close", title: "ENT final", cohortId: "batch-10", availableFrom: Date.now() });
      const again = await runPushCron(cronEnv());
      expect(again.events).toBe(0);
      expect(mock.sent).toHaveLength(170);
    } finally { mock.restore(); }
  }, 30_000);

  it("stops announcing an exam dropped mid-fan-out, and a later edit cannot revive it", async () => {
    await seedStudents(120);
    const env = cronEnv({ PUSH_FANOUT_BUDGET_PER_RUN: "200", BULK_OP_BUDGET: "900" });
    await queueExamPublished(env,
      { examId: "e-drop", title: "ENT final", cohortId: "batch-10", availableFrom: null });
    // The admin closes/deletes the exam while the first page is sending:
    // the drop must land even though a fan-out lease is active, and no
    // later page may go out for an exam that no longer exists.
    let dropped = false;
    const sent: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      sent.push(String(url).split("/").pop()!);
      if (!dropped) { dropped = true; await dropExamPublished(env, "e-drop"); }
      return new Response(null, { status: 201 });
    }) as never;
    try {
      await runPushCron(env);
      expect(sent).toHaveLength(50);
      expect((await eventRow("exam:e-drop")).sent_at).not.toBeNull();
      // A PATCH after the drop syncs the announcement: it must not
      // re-queue a closed/deleted exam as newly published.
      await syncExamPublished(env,
        { examId: "e-drop", title: "ENT final", cohortId: "batch-10", availableFrom: Date.now() - 3600 * 1000 });
      await runPushCron(env);
      expect(sent).toHaveLength(50);
    } finally { globalThis.fetch = original; }
  }, 30_000);

  it("drops stale pending events outside the cron gate, sparing an active fan-out", async () => {
    await seedStudents(3);
    const stale = Date.now() - 49 * 3600 * 1000;
    await queueContentEvent("content:old:today", stale);
    await queueContentEvent("content:active:today", stale);
    await db().prepare("UPDATE push_events SET fanout_cursor = ?, claimed_at = ?, claim_token = 'lease' WHERE event_key = 'content:active:today'")
      .bind(subId(1), Date.now()).run();
    const mock = mockFetch();
    try {
      const result = await runPushCron({ ...(cronEnv() as object), PUSH_CRON_ENABLED: "false" } as never);
      expect(result).toEqual({ events: 0, reminders: 0 });
      expect(mock.sent).toHaveLength(0);
      expect((await eventRow("content:old:today")).sent_at).not.toBeNull();
      // Actively progressing past 48h is not stale: it resumes.
      expect((await eventRow("content:active:today")).sent_at).toBeNull();
    } finally { mock.restore(); }
  }, 30_000);

  it("sweep closing an exam by its window drops its pending announcement, idle sweep costs no push statement", async () => {
    const { sweepExpiredExamAttempts } = await import("../exams");
    const nowMs = Date.now();
    // Minimal exams shape in the same D1 (ensureExamSchema fills the
    // rest); push_events is the core table from beforeEach.
    await db().prepare(
      `CREATE TABLE IF NOT EXISTS exams (
        id TEXT PRIMARY KEY, content_id TEXT NOT NULL DEFAULT 'c', title TEXT NOT NULL DEFAULT 'T',
        duration_minutes INTEGER NOT NULL DEFAULT 60, available_from INTEGER, available_until INTEGER,
        release_policy TEXT NOT NULL DEFAULT 'manual', release_at INTEGER, released_at INTEGER,
        status TEXT NOT NULL DEFAULT 'active', created_by TEXT NOT NULL DEFAULT 'admin',
        created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)`,
    ).run();
    await db().prepare("DELETE FROM exams").run();
    const seedExam = (id: string, until: number | null) =>
      db().prepare("INSERT INTO exams (id, available_from, available_until, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)")
        .bind(id, nowMs - 3600 * 1000, until, nowMs, nowMs);
    await db().batch([
      seedExam("e-swept-1", nowMs - 1000),
      seedExam("e-swept-2", nowMs - 2000),
      seedExam("e-still-open", nowMs + 3600 * 1000),
    ]);
    const env = cronEnv() as any;
    for (const id of ["e-swept-1", "e-swept-2", "e-still-open"]) {
      await queueExamPublished(env, { examId: id, title: id, cohortId: "batch-10", availableFrom: null });
    }
    // Count push_events statements the sweep sends: idle must be zero,
    // closing two exams exactly one (not one per exam).
    let pushStatements = 0;
    let totalStatements = 0;
    const counting = {
      prepare(sql: string) {
        totalStatements += 1;
        if (/push_events/.test(sql)) pushStatements += 1;
        return db().prepare(sql);
      },
      batch: (stmts: unknown[]) => (db() as any).batch(stmts),
    };
    const sweepEnv = { DB: counting, EXAMS_DB: counting } as never;
    await sweepExpiredExamAttempts(sweepEnv);
    expect(pushStatements).toBe(1);
    expect((await eventRow("exam:e-swept-1")).sent_at).not.toBeNull();
    expect((await eventRow("exam:e-swept-2")).sent_at).not.toBeNull();
    expect((await eventRow("exam:e-still-open")).sent_at).toBeNull();
    const statuses = await db().prepare("SELECT id, status FROM exams ORDER BY id").all<any>();
    expect(statuses.results.map((r: any) => `${r.id}:${r.status}`))
      .toEqual(["e-still-open:active", "e-swept-1:closed", "e-swept-2:closed"]);
    // Idle: nothing left to close, so no push statement at all, and
    // the whole exam sweep is its usual four statements (the folded
    // open/close UPDATE, scheduled-release SELECT, round-5
    // immediate-release SELECT, expired-attempts SELECT) —
    // the RETURNING drop adds nothing when nothing closes.
    pushStatements = 0;
    totalStatements = 0;
    await sweepExpiredExamAttempts(sweepEnv);
    expect(pushStatements).toBe(0);
    expect(totalStatements).toBe(4);
  }, 30_000);
});

describe("paid pack push never names the pack", () => {
  const paidBilling = parseBillingSettings({ cohortPaidPacks: { "batch-10": ["qbank/secret-pack"] } });
  const setBilling = (billing = paidBilling) =>
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, EMPTY_COHORTS, new Set(), null, billing);

  it("a paid pack publish announces generically, no title", async () => {
    setBilling();
    const { db, calls } = fakeDb();
    await queueContentPublished({ DB: db, ...configured } as never, {
      objectId: "obj-1", title: "Secret Pack Title", packId: "qbank/secret-pack", cohortId: "batch-10",
    });
    expect(calls[0].binds[2]).toBe(GENERIC_PACK_DETAIL);
    expect(JSON.stringify(calls[0].binds)).not.toContain("Secret Pack Title");
    expect(eventPushCopy({ kind: "content", title: "x", body: GENERIC_PACK_DETAIL }, "en"))
      .toEqual({ title: "New content published", body: "New content is now available." });
    expect(eventPushCopy({ kind: "content", title: "x", body: GENERIC_PACK_DETAIL }, "ar").body)
      .not.toContain("Secret");
  });

  it("a paid pack correction carries neither title nor uid navigate", async () => {
    setBilling();
    const { db, calls } = fakeDb();
    await queueContentEditPush({ DB: db, ...configured } as never, {
      packUid: "secret-uid", packTitle: "Secret Pack Title", packId: "qbank/secret-pack", cohortId: "batch-10",
    });
    expect(calls[0].binds[3]).toBe(GENERIC_PACK_DETAIL);
    expect(calls[0].binds[4]).toBe("/");
    expect(String(calls[0].binds[3])).not.toContain("Secret");
    expect(String(calls[0].binds[4])).not.toContain("secret-uid");
  });

  it("a free pack keeps its title and deep link", async () => {
    setBilling();
    const { db, calls } = fakeDb();
    await queueContentPublished({ DB: db, ...configured } as never, {
      objectId: "obj-2", title: "Free Pack", packId: "qbank/free-pack", cohortId: "batch-10",
    });
    expect(JSON.parse(String(calls[0].binds[2]))).toEqual({ packId: "qbank/free-pack", detail: "Free Pack" });
    const edit = fakeDb();
    await queueContentEditPush({ DB: edit.db, ...configured } as never, {
      packUid: "free-uid", packTitle: "Free Pack", packId: "qbank/free-pack", cohortId: "batch-10",
    });
    expect(JSON.parse(String(edit.calls[0].binds[3]))).toEqual({ packId: "qbank/free-pack", detail: "Free Pack" });
    expect(edit.calls[0].binds[4]).toBe("/qbank/?uid=free-uid");
  });

  it("unknown billing and an unidentified pack while anything is sold genericize", async () => {
    invalidateWorkerPlan();
    const unknown = fakeDb();
    await queueContentPublished({ DB: unknown.db, ...configured } as never, {
      objectId: "obj-3", title: "Maybe Paid", packId: "qbank/free-pack", cohortId: "batch-10",
    });
    expect(unknown.calls[0].binds[2]).toBe(GENERIC_PACK_DETAIL);

    setBilling();
    const unidentified = fakeDb();
    await queueContentEditPush({ DB: unidentified.db, ...configured } as never, {
      packUid: "some-uid", packTitle: "Some Pack", cohortId: "batch-10",
    });
    expect(unidentified.calls[0].binds[3]).toBe(GENERIC_PACK_DETAIL);
    expect(unidentified.calls[0].binds[4]).toBe("/");

    // Nothing sold anywhere: an unidentified pack is provably free.
    setBilling(EMPTY_BILLING);
    const open = fakeDb();
    await queueContentPublished({ DB: open.db, ...configured } as never, {
      objectId: "obj-4", title: "Open Pack", cohortId: "batch-10",
    });
    expect(JSON.parse(String(open.calls[0].binds[2]))).toEqual({ packId: null, detail: "Open Pack" });
    invalidateWorkerPlan();
  });
});
