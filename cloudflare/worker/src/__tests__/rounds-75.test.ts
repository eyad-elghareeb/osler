/**
 * Round 75: webhook/filter/window fields still changed meaning silently,
 * the same family as rounds 62-74, in the doors those rounds had not
 * reached. Absent keeps each default; every other present spelling
 * refuses before any write, scan or dispatch.
 *
 * 1. Webhook registration accepted an empty/unknown/duplicate event list
 *    (a hook that could never fire as registered, answering 201),
 *    ignored `enabled: false` and went live, and took a blank secret as
 *    the HMAC key. The dispatcher matched subscriptions by substring
 *    (`events LIKE '%<event>%'`), so "xuser.registered" received every
 *    user.registered payload.
 * 2. Analytics range=garbage read as 24h, live=garbage paid the heavy
 *    bucket scan, and content window=garbage read as 0 — the all-time
 *    full-pool scan, the most expensive read in the worker.
 * 3. Question-bank question status garbage dropped the filter and listed
 *    every question; audit from/to garbage read as no bound and q
 *    clipped at 100; AI usage days garbage read as 14 and out-of-range
 *    clamped. The audit search box now caps at the same 100.
 *
 * No new user-facing strings (the search box only gains the cap the
 * worker keeps), so no Arabic translation is owed. Wiring the webhook
 * dispatcher to its events remains pending — this round only makes
 * registration and subscription matching honest.
 */
import { describe, expect, it } from "vitest";
import { parseWebhookEvents, webhookSubscribes, WEBHOOK_EVENT_NAMES } from "../webhook-url";
import { parseAnalyticsRange } from "../analytics";
import rawAdmin from "../admin.ts?raw";
import rawAnalytics from "../analytics.ts?raw";
import rawAi from "../ai.ts?raw";
import rawIndex from "../index.ts?raw";
import rawDispatch from "../webhook-dispatch.ts?raw";
import rawBanks from "../question-banks.ts?raw";
import { sourceText } from "./source-text";

const admin = sourceText(rawAdmin);
const analytics = sourceText(rawAnalytics);
const ai = sourceText(rawAi);
const index = sourceText(rawIndex);
const banks = sourceText(rawBanks);

describe("webhook events must name known events, once each", () => {
  it("accepts each known event and the full set", () => {
    for (const name of WEBHOOK_EVENT_NAMES) {
      expect(parseWebhookEvents(JSON.stringify([name]))).toEqual([name]);
    }
    expect(parseWebhookEvents(JSON.stringify(WEBHOOK_EVENT_NAMES))).toEqual(WEBHOOK_EVENT_NAMES);
  });

  it("refuses empty, unknown, duplicate and malformed lists", () => {
    for (const raw of [
      "[]",
      '["user.deleted"]',
      '["user.registered","user.registered"]',
      '["user.registered",42]',
      '"user.registered"',
      "not json",
      "",
      42,
      null,
      undefined,
      ["user.registered"],
    ]) {
      expect(parseWebhookEvents(raw)).toBeNull();
    }
  });

  it("subscription matching is exact, not substring", () => {
    expect(webhookSubscribes('["user.registered"]', "user.registered")).toBe(true);
    expect(webhookSubscribes('["xuser.registered"]', "user.registered")).toBe(false);
    expect(webhookSubscribes('["user.registered.extra"]', "user.registered")).toBe(false);
    expect(webhookSubscribes('["content.published"]', "user.registered")).toBe(false);
    expect(webhookSubscribes("not json", "user.registered")).toBe(false);
    expect(webhookSubscribes(null, "user.registered")).toBe(false);
  });

  it("registration refuses before the insert and stores canonical events + enabled", () => {
    const door = admin.slice(admin.indexOf('path === "/v1/admin/webhooks"'), admin.indexOf("/v1/admin/tokens"));
    const insert = door.indexOf("INSERT INTO webhooks");
    expect(door.indexOf("parseWebhookEvents(body.events)")).toBeGreaterThan(-1);
    expect(door.indexOf("parseWebhookEvents(body.events)")).toBeLessThan(insert);
    expect(door).toContain("parseBooleanFlag(body.enabled, true)");
    expect(door).toContain("enabled ? 1 : 0");
    expect(door).toContain("secret must be at least 16 characters");
    expect(door).toContain("eventsJson");
  });

  it("the dispatcher no longer substring-matches subscriptions", () => {
    const dispatch = rawDispatch.slice(rawDispatch.indexOf("export async function dispatchWebhook"));
    expect(dispatch).not.toContain("WHERE enabled = 1 AND events LIKE");
    expect(dispatch).toContain("webhookSubscribes(hook.events, event)");
  });
});

describe("analytics range/window/live refuse present garbage", () => {
  const url = (qs: string) => new URL(`https://worker.test/v1/admin/analytics/overview${qs}`);
  it("absent keeps 24h, listed values pass, the rest refuse", () => {
    expect(parseAnalyticsRange(url(""))).toBe("24h");
    expect(parseAnalyticsRange(url("?range=7d"))).toBe("7d");
    expect(parseAnalyticsRange(url("?range=30d"))).toBe("30d");
    for (const qs of ["?range=", "?range=30", "?range=90d", "?range=24H", "?range=constructor"]) {
      expect(parseAnalyticsRange(url(qs))).toBeNull();
    }
  });

  it("the handler refuses before any panel branch", () => {
    const handler = analytics.slice(analytics.indexOf("export async function handleAnalytics"));
    expect(handler.indexOf("parseAnalyticsRange(url) === null")).toBeLessThan(
      handler.indexOf('path === "/v1/admin/analytics/overview"'),
    );
    expect(handler).toContain('"live must be 0 or 1"');
    expect(handler).toContain('"window must be an integer from 0 to 365"');
  });
});

describe("filter/window doors refuse instead of widening", () => {
  it("question-bank status garbage refuses instead of listing all", () => {
    // Round 105: the filter enum is the question lifecycle
    // (draft/published), not the bank's (draft/open/closed).
    expect(banks).toContain("status && !QUESTION_STATUSES.includes(status as any)");
    expect(banks).not.toContain("if (status && QUESTION_STATUSES.includes(status as any))");
  });

  it("audit bounds and search refuse garbage, inversion and clipping", () => {
    const door = admin.slice(admin.indexOf('request.method === "GET" && path === "/v1/admin/audit"'), admin.lastIndexOf("/v1/admin/audit/verify"));
    expect(door).toContain("q must be at most 100 characters");
    expect(door).toContain("from and to must be non-negative ms-epoch integers");
    expect(door).toContain("from must not be after to");
    expect(door).not.toContain('.slice(0, 100)');
  });

  it("AI usage days refuse garbage and out-of-range instead of clamping", () => {
    const start = ai.indexOf('"/v1/admin/ai/usage/daily"');
    const door = ai.slice(start, ai.indexOf("sumDailyCountersByDay", start));
    expect(door).toContain("days must be an integer from 7 to 30");
    expect(door).not.toContain("Math.min(30, Math.max(7");
  });
});
