import { describe, expect, it } from "vitest";
import { GUEST_TOKEN_TTL_MS, MEDIA_TOKEN_TTL_MS, mintGuestToken, mintMediaToken, verifyGuestToken, verifyMediaToken } from "../guest-credential";
import { __setWorkerPlanForTests } from "../worker-plan";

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

  it("carries the semester with the batch, and reads a token without one as batch-wide", async () => {
    const scoped = await mintGuestToken(env, undefined, "aid", "batch-a", undefined, "sem-7");
    const identity = await verifyGuestToken(env, scoped!.token);
    expect(identity?.cohort).toBe("batch-a");
    expect(identity?.semester).toBe("sem-7");
    // A credential minted before semesters existed (no `sem` claim) means the
    // whole batch, not "the semester is unknown" — the same reading `coh` gets
    // on a credential minted before cohorts existed.
    const bare = await mintGuestToken(env, undefined, "aid", "batch-a");
    expect((await verifyGuestToken(env, bare!.token))?.semester).toBeNull();
    // The media token carries it too: a content URL is minted from the guest
    // credential and must not lose the semester on the way.
    const media = await mintMediaToken(env, undefined, "aid", "batch-a", "sem-7");
    expect((await verifyMediaToken(env, media!.token))?.semester).toBe("sem-7");
    // And the claim is inside the signature: editing it invalidates the token.
    const [payload, signature] = scoped!.token.split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const forged = Buffer.from(JSON.stringify({ ...claims, sem: "sem-8" })).toString("base64url");
    expect(await verifyGuestToken(env, `${forged}.${signature}`)).toBeNull();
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

describe("media tokens", () => {
  it("mints a short-lived token that verifies", async () => {
    const minted = await mintMediaToken(env);
    expect(minted).not.toBeNull();
    expect(minted!.expiresAt - Date.now()).toBeLessThanOrEqual(MEDIA_TOKEN_TTL_MS);
    expect(minted!.expiresAt - Date.now()).toBeGreaterThan(MEDIA_TOKEN_TTL_MS - 5_000);
    expect(await verifyMediaToken(env, minted!.token)).not.toBeNull();
  });

  it("keeps a guest's contributor id when one is passed in", async () => {
    const minted = await mintMediaToken(env, MEDIA_TOKEN_TTL_MS, "device-stable-id");
    expect((await verifyMediaToken(env, minted!.token))?.aid).toBe("device-stable-id");
  });

  it("cannot be swapped with a guest credential in either direction", async () => {
    // The two kinds are signed under different derived keys and carry different
    // typ values, so a URL token can never be replayed as the week-long
    // credential, nor the credential presented where a media token is expected.
    const guest = await mintGuestToken(env);
    const media = await mintMediaToken(env);
    expect(await verifyMediaToken(env, guest!.token)).toBeNull();
    expect(await verifyGuestToken(env, media!.token)).toBeNull();
  });

  it("rejects an expired media token and takes no renewal grace", async () => {
    const minted = await mintMediaToken(env, -60_000, "expired-media");
    expect(await verifyMediaToken(env, minted!.token)).toBeNull();
    expect(await verifyMediaToken({}, minted!.token)).toBeNull();
  });

  it("rejects a token signed under a different secret", async () => {
    const minted = await mintMediaToken(env);
    expect(await verifyMediaToken({ JWT_SECRET: "a-different-secret" }, minted!.token)).toBeNull();
  });
});

describe("guest epoch (revocation switch)", () => {
  it("invalidates every credential and media token minted before a bump", async () => {
    __setWorkerPlanForTests(false, 3);
    const guest = await mintGuestToken(env);
    const media = await mintMediaToken(env);
    expect(await verifyGuestToken(env, guest!.token)).not.toBeNull();
    expect(await verifyMediaToken(env, media!.token)).not.toBeNull();
    // An admin bump: everything issued under epoch 3 is dead at once.
    __setWorkerPlanForTests(false, 4);
    expect(await verifyGuestToken(env, guest!.token)).toBeNull();
    expect(await verifyMediaToken(env, media!.token)).toBeNull();
    // Tokens minted after the bump work again.
    const fresh = await mintGuestToken(env);
    expect(await verifyGuestToken(env, fresh!.token)).not.toBeNull();
    __setWorkerPlanForTests(false, 0);
  });
});
