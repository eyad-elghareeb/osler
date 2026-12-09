/**
 * The email-verification policy, as a decision table.
 *
 * The regression this pins: an instance with no mail path used to reject
 * every account holding an unverified address AND withhold the registration
 * session, so such an account could never sign in and never clear the flag.
 * Withholding a session only makes sense when a challenge can be delivered.
 */
import { describe, it, expect } from "vitest";
import { shouldRequireEmailVerification } from "../index";

const ok = { ownerEnabled: true, providerReady: true, appOrigin: "https://school.pages.dev" };

describe("shouldRequireEmailVerification", () => {
  it("enforces verification only when a challenge can actually be sent", () => {
    expect(shouldRequireEmailVerification(ok)).toBe(true);
  });

  it("does not enforce when the owner turned email off", () => {
    expect(shouldRequireEmailVerification({ ...ok, ownerEnabled: false })).toBe(false);
  });

  it("does not enforce when no provider is wired (the lockout bug)", () => {
    expect(shouldRequireEmailVerification({ ...ok, providerReady: false })).toBe(false);
  });

  it("does not enforce without APP_ORIGIN — the link has no base to build on", () => {
    expect(shouldRequireEmailVerification({ ...ok, appOrigin: undefined })).toBe(false);
    expect(shouldRequireEmailVerification({ ...ok, appOrigin: "" })).toBe(false);
  });

  it("does not enforce on a bare instance, so a fresh signup signs straight in", () => {
    expect(
      shouldRequireEmailVerification({ ownerEnabled: true, providerReady: false }),
    ).toBe(false);
  });
});
