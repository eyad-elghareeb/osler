import { describe, expect, it } from "vitest";
import { mintGuestToken, verifyGuestToken } from "../guest-credential";

describe("guest credential payload decoding", () => {
  it("verifies a token whose base64url payload contains '_'", async () => {
    // The guest module carried its own decoder with the '_' mapping
    // backwards ("/" -> "_" instead of "_" -> "/"), so any claim set
    // whose payload encoded a '_' failed verification. Current claims
    // are ASCII slugs/uuids, which never encode '_', so this was latent
    // drift from core.ts — pinned here so the copies cannot disagree.
    const env = { JWT_SECRET: "test-secret-for-guest-underscore-suite-0123456789" };
    const minted = await mintGuestToken(env, undefined, "a\uFFFF\uFFFF\uFFFF0", "batch-a");
    expect(minted).not.toBeNull();
    expect(minted!.token.split(".")[0]).toContain("_");
    const identity = await verifyGuestToken(env, minted!.token);
    expect(identity?.aid).toBe("a\uFFFF\uFFFF\uFFFF0");
    expect(identity?.cohort).toBe("batch-a");
  });
});
