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
