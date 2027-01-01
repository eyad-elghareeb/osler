import assert from "node:assert/strict";
import { test } from "node:test";

import {
  base64UrlEncode,
  gmailOAuthState,
  relaySendMode,
  resetGmailTokenCache,
  sendViaGmailApi,
} from "./gmail-api.ts";

const ENV = {
  GMAIL_USER: "sender@gmail.com",
  GMAIL_OAUTH_CLIENT_ID: "client-id",
  GMAIL_OAUTH_CLIENT_SECRET: "client-secret",
  GMAIL_OAUTH_REFRESH_TOKEN: "refresh-token",
};

test("oauth state: all, partial, none", () => {
  assert.equal(gmailOAuthState(ENV), "oauth");
  assert.equal(gmailOAuthState({ GMAIL_USER: ENV.GMAIL_USER }), null);
  assert.equal(
    gmailOAuthState({ GMAIL_USER: ENV.GMAIL_USER, GMAIL_OAUTH_CLIENT_ID: "x" }),
    "partial",
  );
  assert.equal(
    gmailOAuthState({ ...ENV, GMAIL_OAUTH_REFRESH_TOKEN: "  " }),
    "partial",
  );
});

test("base64url has no padding or +/", () => {
  assert.equal(base64UrlEncode(new TextEncoder().encode("hello?>>")), "aGVsbG8_Pj4");
});

test("send exchanges refresh token once, caches, posts raw message", async () => {
  resetGmailTokenCache();
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("oauth2.googleapis.com")) {
      return Response.json({ access_token: "access-1", expires_in: 3600 });
    }
    return Response.json({ id: "msg-1" });
  }) as typeof fetch;

  await sendViaGmailApi(ENV, "From: a\r\n\r\nbody", fetchFn, 1_000_000);
  await sendViaGmailApi(ENV, "From: a\r\n\r\nbody2", fetchFn, 1_001_000);

  const tokenCalls = calls.filter((c) => c.url.includes("oauth2.googleapis.com"));
  const sendCalls = calls.filter((c) => c.url.includes("gmail.googleapis.com"));
  assert.equal(tokenCalls.length, 1, "second send reuses cached access token");
  assert.equal(sendCalls.length, 2);
  const body = JSON.parse(String(sendCalls[0].init.body)) as { raw: string };
  assert.equal(
    Buffer.from(body.raw, "base64url").toString("utf8"),
    "From: a\r\n\r\nbody",
  );
  const headers = sendCalls[0].init.headers as Record<string, string>;
  assert.equal(headers.authorization, "Bearer access-1");
});

test("token failure surfaces Google error code, never the secrets", async () => {
  resetGmailTokenCache();
  const fetchFn = (async () =>
    Response.json({ error: "invalid_grant" }, { status: 400 })) as typeof fetch;
  await assert.rejects(sendViaGmailApi(ENV, "x", fetchFn, 0), (error: Error) => {
    assert.match(error.message, /invalid_grant/);
    assert.ok(!error.message.includes(ENV.GMAIL_OAUTH_REFRESH_TOKEN));
    assert.ok(!error.message.includes(ENV.GMAIL_OAUTH_CLIENT_SECRET));
    return true;
  });
});

test("relay send mode: one decision for /send, /batch and /health", () => {
  assert.equal(relaySendMode(ENV), "oauth");
  // A partial OAuth set fails loudly even when an app password exists:
  // silently falling back to SMTP is the misconfiguration hiding.
  assert.equal(
    relaySendMode({ GMAIL_USER: ENV.GMAIL_USER, GMAIL_OAUTH_CLIENT_ID: "x", GMAIL_APP_PASSWORD: "abcd" }),
    "partial",
  );
  assert.equal(
    relaySendMode({ GMAIL_USER: ENV.GMAIL_USER, GMAIL_APP_PASSWORD: "abcd efgh" }),
    "smtp",
  );
  // No OAuth and no app password cannot send at all. /send used to
  // discover this only inside the SMTP AUTH attempt, after the
  // per-recipient/global/day rate budgets were already spent.
  assert.equal(relaySendMode({ GMAIL_USER: ENV.GMAIL_USER }), "unconfigured");
  assert.equal(
    relaySendMode({ GMAIL_USER: ENV.GMAIL_USER, GMAIL_APP_PASSWORD: "   " }),
    "unconfigured",
  );
});

test("gmail api fetches are time-bounded and never follow redirects", async () => {
  resetGmailTokenCache();
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("oauth2.googleapis.com")) {
      return Response.json({ access_token: "access-2", expires_in: 3600 });
    }
    return Response.json({ id: "msg-2" });
  }) as typeof fetch;
  await sendViaGmailApi(ENV, "From: a\r\n\r\nbody", fetchFn, 2_000_000);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.ok(call.init.signal instanceof AbortSignal, `${call.url} carries a timeout`);
    assert.equal(call.init.redirect, "manual", `${call.url} never follows a redirect`);
  }
});
