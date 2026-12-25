/**
 * The rate-limit table and the routes that spend it must name the same buckets.
 *
 * The bug this guards: the account route that mints MCP tokens spent
 * "mcp-token" while the table declared "mcp_token", so the declared budget
 * never applied and the route quietly ran on the 60/min fallback. Nothing
 * failed, nothing logged, and raising the declared number would have changed
 * nothing. The same was true of the four Gemini buckets and the three MCP
 * OAuth buckets, which were spent without being declared at all.
 *
 * Two guards now hold:
 *   - the type: `RateLimitBucket` is `keyof typeof RATE_LIMIT_MAX`, so a call
 *     site naming an undeclared bucket does not compile;
 *   - this file: every bucket the routes spend is listed as a
 *     `RateLimitBucket`, so a rename that compiles in one place and not the
 *     other (or a table entry deleted while its call site stays) fails here.
 */

import { describe, it, expect } from "vitest";
import { RATE_LIMIT_MAX, type RateLimitBucket } from "../rate-buckets";

/** Every bucket a route spends, by name. Adding a call site with a new bucket
 *  means adding it here, which is the point. */
const SPENT: RateLimitBucket[] = [
  "admin",
  "admin:bulk",
  "analytics",
  "analytics_user",
  "auth:google:consume",
  "auth:google:start",
  "auth:login",
  "auth:refresh",
  "auth:register",
  "auth:reset",
  "content",
  "public:metadata",
  "content:edits",
  "exam_user",
  "gemini:live",
  "gemini:live:ip",
  "gemini:proxy",
  "gemini:proxy:ip",
  "guest",
  "ip:bulk",
  "ip:global",
  "mcp:authorize",
  "mcp:register",
  "mcp:token",
  "mcp_token",
  "mcp_token_mint",
  "media",
  "qstats",
  "qstats_read",
  "qstats_user",
  "realtime",
  "realtime_upgrade",
  "realtime_user",
  "account:export",
  "account:mutation",
  "sync_ip",
  "sync_user",
  "ticket",
  "ticket_read",
  "seam:ticket",
  "ticket_user",
  "ai:voice",
  "ai:assistant",
  "assistant_store_user",
  "bank_answer_user",
  "bank_read_user",
  "exports_read_user",
  "student_read_user",
  "attempts_user",
  "reviews_user",
  "exports_user",
  "announcements_user",
  "ai:chat",
  "ai:chat:ip",
  "ai:key",
  "content:search",
  "guest:token",
  "media:token",
  "pdf:text",
  "voice_upgrade",
  "auth:code",
  "auth:code:request",
  "access:request",
  "qstats_user",
  "analytics_user",
  "push:test",
  "push:write",
];

describe("rate-limit bucket table", () => {
  it("declares a budget for every bucket a route spends", () => {
    for (const bucket of SPENT) {
      expect(RATE_LIMIT_MAX[bucket], bucket).toBeTypeOf("number");
    }
  });

  it("gives every bucket a positive whole budget", () => {
    for (const [bucket, max] of Object.entries(RATE_LIMIT_MAX)) {
      expect(Number.isInteger(max) && max > 0, bucket).toBe(true);
    }
  });

  it("names every bucket without a hyphen", () => {
    // The original drift was a hyphen where the table had an underscore. A
    // hyphenated key is legal TS but is how a call site and its table entry
    // stop matching without either one looking wrong.
    for (const bucket of Object.keys(RATE_LIMIT_MAX)) {
      expect(bucket.includes("-"), bucket).toBe(false);
    }
  });

  it("keeps minting tokens on a tighter budget than using one", () => {
    expect(RATE_LIMIT_MAX.mcp_token_mint).toBeLessThan(RATE_LIMIT_MAX.mcp_token);
  });
});
