import { describe, expect, it } from "vitest";
import { GUEST_TOKEN_TTL_MS, mintGuestToken, verifyGuestToken } from "../guest-credential";

const env = { JWT_SECRET: "test-secret-for-guest-credentials" };

describe("guest credentials", () => {
  it("mints a token that verifies with the same contributor id", async () => {
    const minted = await mintGuestToken(env);
    expect(minted).not.toBeNull();
    const identity = await verifyGuestToken(env, minted!.token);
    expect(identity).not.toBeNull();
    expect(identity!.aid).toMatch(/^[0-9a-f-]{36}$/i);
    expect(identity!.exp).toBe(minted!.expiresAt);
    expect(minted!.expiresAt - Date.now()).toBeLessThanOrEqual(GUEST_TOKEN_TTL_MS);
    expect(minted!.expiresAt - Date.now()).toBeGreaterThan(GUEST_TOKEN_TTL_MS - 5_000);
  });

  it("keeps a caller-supplied contributor id (the renewal path)", async () => {
    // Renewal presents the previous credential and re-mints with its aid, so
    // one device keeps one stable contributor id across weekly renewals.
    const minted = await mintGuestToken(env, GUEST_TOKEN_TTL_MS, "device-stable-id");
    const identity = await verifyGuestToken(env, minted!.token);
    expect(identity?.aid).toBe("device-stable-id");
  });

  it("rejects a token under a different secret", async () => {
    const minted = await mintGuestToken(env);
    expect(await verifyGuestToken({ JWT_SECRET: "a-different-secret" }, minted!.token)).toBeNull();
  });

  it("rejects a tampered signature", async () => {
    const minted = await mintGuestToken(env);
    const last = minted!.token[minted!.token.length - 1];
    const tampered = minted!.token.slice(0, -1) + (last === "A" ? "B" : "A");
    expect(await verifyGuestToken(env, tampered)).toBeNull();
  });

  it("rejects an expired token, but accepts it inside the renewal grace", async () => {
    const minted = await mintGuestToken(env, -60_000, "grace-aid");
    expect(await verifyGuestToken(env, minted!.token)).toBeNull();
    const renewed = await verifyGuestToken(env, minted!.token, 120_000);
    expect(renewed?.aid).toBe("grace-aid");
  });

  it("refuses to mint or verify without a secret", async () => {
    expect(await mintGuestToken({})).toBeNull();
    expect(await verifyGuestToken({}, "whatever.token")).toBeNull();
  });
});
