// The wiring guard: the shared counter only helps the routes that actually ask
// it. `allowWithAppeal` is the appeal-aware entry point, `rateLimit` is the
// per-isolate map on its own — and the second one is still the right call on
// every cheap route, which is why this cannot be a blanket rule.
//
// So the guard pins the exact set of expensive buckets that must go through
// the appeal, and fails if any of them drifts back to the bare limiter. It
// cannot know that a NEW expensive route was left on the in-memory map; that
// stays a review question, and this file says so rather than implying cover.

import { describe, expect, it } from "vitest";
// Source as text, the same way media-token-scope.test.ts reads it: the point
// is which call site a route uses, and that is not observable from a runtime
// import without standing up the whole worker.
import indexSource from "../index.ts?raw";
import analyticsSource from "../analytics.ts?raw";
import aiSource from "../ai.ts?raw";

/** Buckets whose burst is genuinely expensive, and the exact call site that
 *  must carry each one: a PDF parse, a sync push (both halves), a search
 *  fan-out, a mail-sending auth request, an AI turn, a realtime ticket.
 *  Everything else stays on the in-memory map on purpose — the free plan
 *  allows 100,000 Durable Object requests a day and the sync hub spends some. */
const APPEAL_CALL_SITES: { bucket: string; call: string }[] = [
  { bucket: "pdf:text", call: 'allowWithAppeal(env, ip, "pdf:text")' },
  { bucket: "sync_user", call: 'allowWithAppeal(env, session.user.id, "sync_user", { user: true })' },
  { bucket: "sync_ip", call: 'allowWithAppeal(env, ip, "sync_ip")' },
  { bucket: "content:search", call: 'allowWithAppeal(env, clientIp(request), "content:search")' },
  { bucket: "auth:reset", call: 'allowWithAppeal(env, ip, "auth:reset")' },
  { bucket: "auth:code:request", call: 'allowWithAppeal(env, ip, "auth:code:request")' },
  { bucket: "realtime", call: 'allowWithAppeal(env, ip, "realtime")' },
];

describe("appeal wiring", () => {
  for (const { bucket, call } of APPEAL_CALL_SITES) {
    it(`decides "${bucket}" through the appeal`, () => {
      expect(indexSource + analyticsSource).toContain(call);
      // The bare limiter must not be the whole check for this bucket any more.
      expect(indexSource + analyticsSource).not.toContain(`!rateLimit(ip, "${bucket}")`);
    });
  }

  it("routes the AI budget through the appeal too", () => {
    expect(indexSource + analyticsSource).toContain('allowWithAppeal(env, session.user.id, "sync_user", { user: true })');
    // Typed bucket, not `any`: an undeclared bucket name must not compile
    // (that is how "ai:voice" shipped undeclared and refused every session).
    expect(indexSource + analyticsSource).toContain("rateLimitUser: (userId: string, bucket) => allowWithAppeal(env, userId, bucket, { user: true })");
    // The AI route context may now answer a promise, so its checks are awaited.
    expect(aiSource).toContain('if (!(await ctx.rateLimitUser(userId, "ai:chat"))');
    expect(aiSource).toContain('if (!(await ctx.rateLimitUser(userId, "ai:key")))');
  });

  it("keeps the cheap routes on the in-memory map", () => {
    // If one of these ever needs the shared counter it should move into the
    // list above deliberately, not by copy-paste.
    for (const bucket of ["content", "guest", "media:token", "auth:login"]) {
      expect(indexSource + analyticsSource).toContain(`rateLimit(ip, "${bucket}")`);
      expect(indexSource + analyticsSource).not.toContain(`allowWithAppeal(env, ip, "${bucket}")`);
    }
  });
});

describe("realtime and account quota wiring", () => {
  it("puts cheap IP and per-account upgrade checks before D1 and the hub, without appealing", () => {
    const start = indexSource.indexOf('url.pathname === "/v1/realtime"');
    const end = indexSource.indexOf("// ── Exam pack assets", start);
    const upgrade = indexSource.slice(start, end);
    const stages = ['rateLimit(ip, "realtime_upgrade")', "await verifyRealtimeTicket(", 'rateLimitUser(verified.userId, "realtime_user")', "env.DB.prepare", "getByName"].map((s) => upgrade.indexOf(s));
    expect(stages[0]).toBeGreaterThanOrEqual(0);
    expect(stages.every((n, i) => i === 0 || n > stages[i - 1])).toBe(true);
    expect(upgrade).not.toContain("allowWithAppeal");
  });

  it("meters export before loading progress and caps account mutations by user", () => {
    const start = indexSource.indexOf('url.pathname === "/v1/account/export"');
    const exportRoute = indexSource.slice(start, indexSource.indexOf('request.method === "DELETE"', start));
    expect(exportRoute.indexOf('rateLimitUser(session.user.id, "account:export")')).toBeGreaterThan(0);
    expect(exportRoute.indexOf('rateLimitUser(session.user.id, "account:export")')).toBeLessThan(exportRoute.indexOf("getAllDocuments"));
    expect(indexSource + analyticsSource).toContain('!rateLimitUser(session.user.id, "account:mutation")');
  });
});

describe("authenticated ingest metering", () => {
  // Attempts, reviews, exports and announcement posts each write D1 rows
  // (exports also queue a build) and previously carried no meter at all:
  // rateLimit() is what charges ip:global, so an unmetered route was not
  // even counted there. Pin the call sites so a refactor cannot drop them.
  it("meters attempts and reviews per user and against the daily ingest cap", () => {
    for (const bucket of ["attempts_user", "reviews_user"]) {
      expect(indexSource).toContain(`rateLimitUser(session.user.id, "${bucket}")`);
    }
    expect(indexSource.match(/dailyWriteCountOk\(env, "ingest", planLimits\(\)\.ingestDailyWriteCap\)/g)).toHaveLength(2);
    expect(indexSource).toContain('bumpDailyCounter(env, "ingest", applied.inserted)');
    expect(indexSource).toContain('bumpDailyCounter(env, "ingest", applied.accepted)');
  });

  it("meters bank answers, export polling and student reads per user", () => {
    expect(indexSource).toContain('rateLimitUser(session.user.id, "exports_read_user")');
    expect(indexSource).toContain('rateLimitUser(session.user.id, "student_read_user")');
    expect(aiSource).toContain('ctx.rateLimitUser(userId, "student_read_user")');
    expect(aiSource).toContain('"ai:assistant"');
  });

  it("meters export queueing and announcement posting per user", () => {
    expect(indexSource).toContain('rateLimitUser(session.user.id, "exports_user")');
    expect(indexSource).toContain('rateLimitUser(session.user.id, "announcements_user")');
  });
});

it("streams PDF uploads through the byte cap before parsing", () => {
  const start = indexSource.indexOf('url.pathname === "/v1/pdf/text"');
  const route = indexSource.slice(start, indexSource.indexOf("// ── From here on:", start));
  expect(route).toContain("readBinaryBody(request, MAX_PDF_BYTES)");
  expect(route).not.toContain("request.arrayBuffer()");
});

it("checks decoded telemetry size and builds at most one presence upsert per envelope", () => {
  // The ingest moved to analytics.ts with its size check and presence upsert.
  const start = analyticsSource.indexOf("const TELEMETRY_BODY_MAX_BYTES");
  const endMarker = analyticsSource.indexOf("/* ── QBank choice stats", start);
  const handler = analyticsSource.slice(start, endMarker === -1 ? analyticsSource.length : endMarker);
  // A marker-sliced guard fails by going empty, and an empty string satisfies
  // every `not.toContain` in this test. Prove the slice found its region first.
  expect(start).toBeGreaterThan(-1);
  expect(handler.length).toBeGreaterThan(500);
  expect(handler).toContain("readJsonBody(request, TELEMETRY_BODY_MAX_BYTES)");
  expect(handler.match(/INSERT INTO analytics_presence/g)).toHaveLength(1);
  expect(handler).toContain('candidates.push({ item: null, cls: "ping" })');
  // One boolean decides the touch for the whole envelope: the single
  // presence upsert above and its counter charge are the only two blocks
  // gated on it, both built once after the event loop, never per ping.
  expect(handler).toContain("const touchPresence = !presenceAtCap;");
  expect(handler.match(/if \(touchPresence\) \{/g)).toHaveLength(2);
});
