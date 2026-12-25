import { describe, expect, it } from "vitest";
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

import { fanOut, pushCopy, queueExamPublished, runPushCron } from "../push";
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
    expect(calls[0].binds[5]).toBe(opens);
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
  });

  it("scheduled content publish is not silent", () => {
    const src = cronSource as string;
    expect(src).not.toContain("publishContentObject(env, obj.id, obj.created_by || \"system\", null, { silent: true })");
  });
});

describe("runPushCron gate", () => {
  it("stays off until PUSH_CRON_ENABLED=true, touching no D1", async () => {
    const { db, calls } = fakeDb();
    const env = { DB: db, ...configured } as never;
    expect(await runPushCron(env)).toEqual({ events: 0, reminders: 0 });
    expect(await runPushCron({ ...(env as object), PUSH_CRON_ENABLED: "false" } as never))
      .toEqual({ events: 0, reminders: 0 });
    expect(calls).toHaveLength(0);
  });

  it("when enabled, only fans out events whose time has arrived, to cohort members", async () => {
    const { db, calls } = fakeDb(0);
    await runPushCron({ DB: db, ...configured, PUSH_CRON_ENABLED: "true" } as never);
    const pending = calls.find((c) => c.sql.includes("FROM push_events WHERE sent_at IS NULL"));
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
