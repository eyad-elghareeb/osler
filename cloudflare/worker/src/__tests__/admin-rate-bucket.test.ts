/**
 * Which rate-limit bucket an admin request spends.
 *
 * The split exists because bulk routes are inherently many requests: an
 * auto-looper re-invokes a budget-bounded run until it reports `complete:true`,
 * which is 200+ calls for a large folder on a Workers Free plan. Sharing the
 * interactive `admin` bucket meant a long import ate the operator's own budget,
 * so their clicks and page loads 429ed while a background job ran.
 *
 * Every loop route is listed explicitly, and the list is asserted below. A
 * silently-missed route is the failure mode that matters: it puts a 200-request
 * loop back on the interactive budget and nothing else notices.
 */

import { describe, it, expect } from "vitest";
import { adminRateBucket } from "../rate-limit";

/** Every route that runs a bounded loop the client re-invokes. */
const BULK_ROUTES = [
  "/v1/admin/content/adopt-folder",
  "/v1/admin/content/backfill",
  "/v1/admin/content/copy-prefix",
  "/v1/admin/content/gc-orphans",
  "/v1/admin/content/discard-staged",
  "/v1/admin/content/regenerate-manifest",
  "/v1/admin/content/verify-prefix",
  "/v1/admin/content/r2-delete-prefix",
  "/v1/admin/content/upload-multipart/init",
  "/v1/admin/content/upload-multipart/part",
  "/v1/admin/content/upload-multipart/complete",
  "/v1/admin/content/publish-staged",
  // A folder upload is one request per file (up to the 1,000-file cap) —
  // bulk by construction.
  "/v1/admin/content/upload-file",
  "/v1/admin/content/r2-rename-prefix",
  "/v1/mcp",
  "/v1/mcp/",
];

/** Interactive routes that must NOT be starved by a running import. */
const INTERACTIVE_ROUTES = [
  "/v1/admin/me",
  "/v1/admin/stats",
  "/v1/admin/content",
  "/v1/admin/content/r2-keys",
  "/v1/admin/content/objects",
  // The duplicate check is a debounced interactive preview; keeping it on
  // the interactive bucket caps existence-oracle probing by low-tier staff.
  "/v1/admin/content/upload-duplicates",
  "/v1/admin/review",
  "/v1/admin/users",
  "/v1/admin/audit",
  "/v1/admin/analytics/overview",
  "/v1/admin/tickets",
];

describe("adminRateBucket", () => {
  it("spends the bulk bucket on every loop route", () => {
    for (const p of BULK_ROUTES) expect(adminRateBucket(p), p).toBe("admin:bulk");
  });

  it("spends the interactive bucket on everything else", () => {
    for (const p of INTERACTIVE_ROUTES) expect(adminRateBucket(p), p).toBe("admin");
  });

  it("does not match a route that merely STARTS with a bulk name", () => {
    // A prefix match on "backfill" would also swallow "/v1/admin/content/backfillX".
    // Cheap to pin, and the kind of thing a future rename introduces silently.
    expect(adminRateBucket("/v1/admin/content/backfilling")).toBe("admin");
  });

  it("does not treat a non-admin path as bulk", () => {
    expect(adminRateBucket("/v1/mcp-authorize")).toBe("admin");
    expect(adminRateBucket("/v1/content/manifest")).toBe("admin");
  });

  it("covers every /v1/mcp route, not just the bare path", () => {
    expect(adminRateBucket("/v1/mcp")).toBe("admin:bulk");
    expect(adminRateBucket("/v1/mcp?session=1")).toBe("admin:bulk");
  });
});
