import { describe, expect, it } from "vitest";
import source from "../index.ts?raw";
import analyticsSource from "../analytics.ts?raw";
import { questionStatsReadAllowed } from "../analytics";
import { mintGuestToken } from "../guest-credential";

/**
 * Peer choice stats are content, so they need a student credential.
 *
 * GET /v1/qbank/stats?uid=… served per-question choice distributions, option
 * counts and answer totals to anyone who had a pack uid — the one content-
 * derived read that never asked for the credential every other content route
 * asks for. A pack uid is not a secret worth betting the "content is for
 * students only" rule on, and the rule reading "students only, except this one
 * endpoint" is how exceptions start.
 *
 * The gate itself is the shared one (contentAccessGranted), so this pins the
 * behaviour a caller sees and the fact that the route actually calls it.
 */

const SECRETS = { JWT_SECRET: "test-jwt-secret" } as any;

function requestWith(headers: Record<string, string> = {}) {
  return new Request("https://worker.test/v1/qbank/stats?uid=pack-1", { method: "GET", headers });
}

describe("qbank stats read gate", () => {
  it("refuses an anonymous caller holding only a pack uid", async () => {
    const allowed = await questionStatsReadAllowed(requestWith(), SECRETS, undefined, new URL("https://worker.test/v1/qbank/stats?uid=pack-1"));
    expect(allowed).toBe(false);
  });

  it("accepts the guest credential every other content read accepts", async () => {
    const minted = await mintGuestToken(SECRETS, undefined, undefined, "default");
    expect(minted?.token).toBeTruthy();
    const url = new URL("https://worker.test/v1/qbank/stats?uid=pack-1");
    const allowed = await questionStatsReadAllowed(requestWith({ "x-osler-guest": minted!.token }), SECRETS, undefined, url);
    expect(allowed).toBe(true);
  });

  it("refuses a forged or expired-looking credential", async () => {
    const url = new URL("https://worker.test/v1/qbank/stats?uid=pack-1");
    const forged = await questionStatsReadAllowed(requestWith({ "x-osler-guest": "not-a-token" }), SECRETS, undefined, url);
    expect(forged).toBe(false);
    // A credential signed under a different secret is not a credential.
    const other = await mintGuestToken({ JWT_SECRET: "someone-elses-secret" } as any, undefined, undefined, "default");
    const wrongKey = await questionStatsReadAllowed(requestWith({ "x-osler-guest": other!.token }), SECRETS, undefined, url);
    expect(wrongKey).toBe(false);
  });

  it("keeps the gate on the route itself, not only in the helper", () => {
    // The behavioural cases above pass as long as the helper works; this is the
    // half that fails if someone later drops the call and serves the stats
    // ungated again (the exact regression this file exists for).
    const idx = source.indexOf('"qstats_read"');
    expect(idx).toBeGreaterThan(-1);
    expect(source.slice(idx, idx + 800)).toContain("questionStatsReadAllowed(request, env, ctx, url)");
  });
});
