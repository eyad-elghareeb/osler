/**
 * Plugins security round 2 (2027-01-01): dedicated
 * PLUGIN_FIELD_ENCRYPTION_KEY migration.
 *  - New plugin/admin-webhook secrets encrypt under the dedicated key
 *    when it is set, and under JWT_SECRET when it is not (staged:
 *    setting the secret is the only operator action, no flag day).
 *  - Reads accept ciphertexts from either key, so rows written before
 *    the dedicated key existed keep working (v1/v2 compat preserved).
 *  - The detailed read reports when a row still sits under the legacy
 *    key (or as legacy plaintext for admin webhooks) so callers can
 *    opportunistically re-encrypt it (compare-and-swap) instead of a
 *    risky bulk migration.
 *  - A malformed dedicated key is a config error at the gate, never a
 *    silent fall-back to JWT_SECRET for new writes.
 */
import { describe, expect, it } from "vitest";
import {
  decryptField,
  decryptPluginField,
  decryptPluginFieldDetailed,
  encryptField,
  encryptPluginField,
} from "../core";
import { originConfigError } from "../http";
import adminSource from "../admin.ts?raw";
import indexSource from "../index.ts?raw";
import pluginsSource from "../plugins.ts?raw";
import webhookDispatchSource from "../webhook-dispatch.ts?raw";

// 32+ byte base64url key material, as deriveFieldKey requires.
const JWT = Buffer.from(new Uint8Array(48).fill(7)).toString("base64url");
const DEDICATED = Buffer.from(new Uint8Array(48).fill(9)).toString("base64url");

const withKey = { JWT_SECRET: JWT, PLUGIN_FIELD_ENCRYPTION_KEY: DEDICATED };
const withoutKey = { JWT_SECRET: JWT };

describe("plugin field encryption key migration", () => {
  it("without the dedicated key, writes stay under JWT_SECRET (unchanged)", async () => {
    const enc = await encryptPluginField("s3cret", withoutKey, "plugin-webhook");
    await expect(decryptField(enc, JWT, "plugin-webhook")).resolves.toBe("s3cret");
    await expect(decryptPluginField(enc, withoutKey, "plugin-webhook")).resolves.toBe("s3cret");
    const detailed = await decryptPluginFieldDetailed(enc, withoutKey, "plugin-webhook");
    expect(detailed).toEqual({ value: "s3cret", key: "legacy", needsUpgrade: false });
  });

  it("with the dedicated key, new writes encrypt under it, not JWT_SECRET", async () => {
    const enc = await encryptPluginField("s3cret", withKey, "plugin-setting");
    await expect(decryptField(enc, DEDICATED, "plugin-setting")).resolves.toBe("s3cret");
    await expect(decryptField(enc, JWT, "plugin-setting")).resolves.toBeNull();
    const detailed = await decryptPluginFieldDetailed(enc, withKey, "plugin-setting");
    expect(detailed).toEqual({ value: "s3cret", key: "dedicated", needsUpgrade: false });
  });

  it("rows written under JWT_SECRET still read after the dedicated key is set, flagged for upgrade", async () => {
    const legacy = await encryptField("old-secret", JWT, "plugin-webhook");
    await expect(decryptPluginField(legacy, withKey, "plugin-webhook")).resolves.toBe("old-secret");
    const detailed = await decryptPluginFieldDetailed(legacy, withKey, "plugin-webhook");
    expect(detailed).toEqual({ value: "old-secret", key: "legacy", needsUpgrade: true });
  });

  it("v1 (pre-context) rows under either key still read", async () => {
    const v1Jwt = await encryptField("v1-secret", JWT);
    const detailed = await decryptPluginFieldDetailed(v1Jwt, withKey, "admin-webhook");
    expect(detailed.value).toBe("v1-secret");
    expect(detailed.needsUpgrade).toBe(true);
  });

  it("context separation still binds: a setting ciphertext never reads as a webhook secret", async () => {
    const enc = await encryptPluginField("s3cret", withKey, "plugin-setting");
    await expect(decryptPluginField(enc, withKey, "plugin-webhook")).resolves.toBeNull();
    await expect(decryptPluginField(enc, withKey, "admin-webhook")).resolves.toBeNull();
  });

  it("legacy plaintext admin-webhook rows read as themselves, flagged for upgrade", async () => {
    const detailed = await decryptPluginFieldDetailed("plain-secret", withKey, "admin-webhook");
    expect(detailed).toEqual({ value: "plain-secret", key: "plaintext", needsUpgrade: true });
  });

  it("undecryptable ciphertext reads null, never the ciphertext", async () => {
    const foreign = await encryptField("s3cret", Buffer.from(new Uint8Array(48).fill(3)).toString("base64url"), "plugin-webhook");
    const detailed = await decryptPluginFieldDetailed(foreign, withKey, "plugin-webhook");
    expect(detailed.value).toBeNull();
    expect(detailed.needsUpgrade).toBe(false);
  });

  it("a malformed dedicated key fails the config gate instead of silently downgrading", () => {
    const request = new Request("https://osler.example/v1/health");
    const base = {
      ALLOWED_ORIGIN: "https://osler.example",
      GEMINI_ENCRYPTION_KEY: Buffer.from(new Uint8Array(48).fill(13)).toString("base64url"),
    } as never;
    expect(originConfigError({ ...(base as object), PLUGIN_FIELD_ENCRYPTION_KEY: "not!base64url!" } as never, request))
      .toMatch(/PLUGIN_FIELD_ENCRYPTION_KEY/);
    expect(originConfigError({ ...(base as object), PLUGIN_FIELD_ENCRYPTION_KEY: "c2hvcnQ" } as never, request))
      .toMatch(/PLUGIN_FIELD_ENCRYPTION_KEY/);
    expect(originConfigError({ ...(base as object), PLUGIN_FIELD_ENCRYPTION_KEY: DEDICATED } as never, request))
      .toBeNull();
    expect(originConfigError(base, request)).toBeNull();
  });

  it("every plugin/admin secret write and read goes through the migration helpers", () => {
    // No direct JWT_SECRET field encryption left in the plugin paths:
    // a new write site bypassing the helper would strand rows under
    // the legacy key after the operator sets the dedicated one.
    for (const source of [pluginsSource, adminSource, indexSource, webhookDispatchSource]) {
      expect(source).not.toMatch(/encryptField\([^)]*env\.JWT_SECRET/);
      expect(source).not.toMatch(/decryptField\([^)]*env\.JWT_SECRET/);
    }
    expect(pluginsSource).toMatch(/encryptPluginField\(/);
    expect(pluginsSource).toMatch(/decryptPluginFieldDetailed\(/);
    expect(adminSource).toMatch(/encryptPluginField\(/);
    expect(webhookDispatchSource).toMatch(/decryptPluginFieldDetailed\(/);
  });

  it("legacy rows are upgraded opportunistically with compare-and-swap, not bulk-rewritten", () => {
    // Admin webhook dispatch re-encrypts a plaintext/legacy row only
    // if it still holds the exact value that was read.
    expect(webhookDispatchSource).toMatch(/UPDATE webhooks SET secret = \? WHERE id = \? AND secret = \?/);
    // Plugin webhook delivery does the same for secret_enc.
    expect(pluginsSource).toMatch(/UPDATE plugin_webhooks SET secret_enc = \? WHERE id = \? AND secret_enc = \?/);
  });
});
