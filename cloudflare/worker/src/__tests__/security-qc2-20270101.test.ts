import { describe, expect, it } from "vitest";
import { decryptField, encryptField } from "../core";
import { webhookHostAllowed } from "../webhook-url";

// 32+ byte base64url key material, as deriveFieldKey requires.
const KEY = Buffer.from(new Uint8Array(48).fill(7)).toString("base64url");

describe("field encryption context separation", () => {
  it("round-trips within its context", async () => {
    const enc = await encryptField("s3cret", KEY, "plugin-webhook");
    expect(enc).not.toBe("s3cret");
    await expect(decryptField(enc, KEY, "plugin-webhook")).resolves.toBe("s3cret");
  });

  it("a ciphertext transplanted to another context does not decrypt", async () => {
    const enc = await encryptField("s3cret", KEY, "plugin-setting");
    await expect(decryptField(enc, KEY, "plugin-webhook")).resolves.toBeNull();
    await expect(decryptField(enc, KEY, "admin-webhook")).resolves.toBeNull();
    await expect(decryptField(enc, KEY)).resolves.toBeNull();
  });

  it("legacy v1 ciphertexts still decrypt in any context (migration path)", async () => {
    // v1 = encryptField without a context, the pre-separation format.
    const legacy = await encryptField("old-secret", KEY);
    await expect(decryptField(legacy, KEY, "plugin-webhook")).resolves.toBe("old-secret");
    await expect(decryptField(legacy, KEY)).resolves.toBe("old-secret");
  });
});

describe("per-host webhook delivery limit", () => {
  it("caps deliveries to one host and does not charge other hosts", () => {
    const host = `victim-${Math.random()}.example.com`;
    let allowed = 0;
    for (let i = 0; i < 200; i += 1) if (webhookHostAllowed(host)) allowed += 1;
    expect(allowed).toBeGreaterThan(0);
    expect(allowed).toBeLessThan(200);
    // The window keys on the registrable domain, so a sibling subdomain
    // shares it (rotating subdomains must not refill the cap); a
    // different registrable domain has its own window.
    expect(webhookHostAllowed(`other-${Math.random()}.example.com`)).toBe(false);
    expect(webhookHostAllowed(`other-${Math.random()}.example.org`)).toBe(true);
  });
});
